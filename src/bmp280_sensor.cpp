#include "bmp280_sensor.h"
#include <Wire.h>

namespace {
  const int PIN_I2C_SDA = 14;
  const int PIN_I2C_SCL = 15; // Strapping pin (MTDO) — HIGH via pull-up is its normal boot state
  const uint32_t I2C_FREQ_HZ        = 100000;
  const uint32_t READ_INTERVAL_MS   = 60000;
  const uint32_t RETRY_INTERVAL_MS  = 10000;
  const uint32_t MEASURE_WAIT_MS    = 30;
  const uint32_t MEASURE_TIMEOUT_MS = 150;
  const uint8_t  CTRL_MEAS_FORCED   = (0b010 << 5) | (0b100 << 2) | 0b01; // osrs_t x2, osrs_p x8, FORCED

  const uint8_t REG_CHIP_ID   = 0xD0;
  const uint8_t REG_RESET     = 0xE0;
  const uint8_t REG_STATUS    = 0xF3;
  const uint8_t REG_CTRL_MEAS = 0xF4;
  const uint8_t REG_CONFIG    = 0xF5;
  const uint8_t REG_DATA      = 0xF7; // press_msb .. temp_xlsb (6 bytes)
  const uint8_t REG_CALIB     = 0x88; // 24 bytes dig_T1..dig_P9

  struct Calib {
    uint16_t T1; int16_t T2, T3;
    uint16_t P1; int16_t P2, P3, P4, P5, P6, P7, P8, P9;
  } calib;

  EnvSnapshot snap;
  bool     measuring     = false;
  uint32_t triggerMs     = 0;
  uint32_t lastTriggerMs = 0;
  uint32_t lastProbeMs   = 0;
  uint32_t lastOkMs      = 0;
  uint8_t  failCount     = 0;
  double   avgTempSum    = 0.0;
  double   avgPressSum   = 0.0;
  uint16_t avgCount      = 0;

  void resetAverage() {
    avgTempSum  = 0.0;
    avgPressSum = 0.0;
    avgCount    = 0;
  }

  void handleFail(uint32_t now) {
    measuring = false;
    if (++failCount >= 3) {
      Serial.println("[ENV] BMP280 stopped responding — will re-probe.");
      snap.present       = false;
      snap.temperature_c = NAN;
      snap.pressure_hpa  = NAN;
      resetAverage();
      lastProbeMs = now;
    }
  }

  bool writeReg(uint8_t reg, uint8_t val) {
    Wire.beginTransmission(snap.i2c_addr);
    Wire.write(reg);
    Wire.write(val);
    return Wire.endTransmission() == 0;
  }

  bool readRegs(uint8_t addr, uint8_t reg, uint8_t* buf, size_t len) {
    Wire.beginTransmission(addr);
    Wire.write(reg);
    if (Wire.endTransmission(false) != 0) return false;
    if (Wire.requestFrom(addr, (uint8_t)len) != len) return false;
    for (size_t i = 0; i < len; i++) buf[i] = Wire.read();
    return true;
  }

  bool isKnownChip(uint8_t id) {
    return id == 0x56 || id == 0x57 || id == 0x58 || id == 0x60;
  }

  bool probe() {
    const uint8_t addrs[] = {0x76, 0x77};
    for (uint8_t addr : addrs) {
      uint8_t id = 0;
      if (!readRegs(addr, REG_CHIP_ID, &id, 1) || !isKnownChip(id)) continue;

      snap.i2c_addr = addr;
      snap.chip_id  = id;

      uint8_t c[24];
      if (!readRegs(addr, REG_CALIB, c, sizeof(c))) return false;
      auto u16 = [&](int i) { return (uint16_t)(c[i] | (c[i + 1] << 8)); };
      calib.T1 = u16(0);           calib.T2 = (int16_t)u16(2);  calib.T3 = (int16_t)u16(4);
      calib.P1 = u16(6);           calib.P2 = (int16_t)u16(8);  calib.P3 = (int16_t)u16(10);
      calib.P4 = (int16_t)u16(12); calib.P5 = (int16_t)u16(14); calib.P6 = (int16_t)u16(16);
      calib.P7 = (int16_t)u16(18); calib.P8 = (int16_t)u16(20); calib.P9 = (int16_t)u16(22);

      // Put chip in SLEEP first so REG_CONFIG writes are never ignored across warm/OTA reboots.
      // config: 0x00 (IIR filter off; averaging is done in software over 5 samples)
      // Trigger one immediate FORCED measurement so a fresh reading is ready ~30 ms after boot.
      if (!writeReg(REG_CTRL_MEAS, 0x00)) return false;
      if (!writeReg(REG_CONFIG, 0x00)) return false;
      if (!writeReg(REG_CTRL_MEAS, CTRL_MEAS_FORCED)) return false;

      snap.present  = true;
      failCount     = 0;
      measuring     = true;
      triggerMs     = millis();
      lastTriggerMs = triggerMs;
      resetAverage();
      Serial.printf("[ENV] %s found at 0x%02X (chip ID 0x%02X) on SDA=GPIO%d / SCL=GPIO%d\n",
                    Bmp280Sensor::chipName(id), addr, id, PIN_I2C_SDA, PIN_I2C_SCL);
      if (id == 0x60) {
        Serial.println("[ENV] Note: this is a BME280 (has humidity) — humidity is not read yet.");
      }
      return true;
    }
    return false;
  }

  // Bosch datasheet integer compensation (BMP280 rev 1.19, section 8.2)
  bool readMeasurement() {
    uint8_t d[6];
    if (!readRegs(snap.i2c_addr, REG_DATA, d, sizeof(d))) return false;
    int32_t adcP = ((int32_t)d[0] << 12) | ((int32_t)d[1] << 4) | (d[2] >> 4);
    int32_t adcT = ((int32_t)d[3] << 12) | ((int32_t)d[4] << 4) | (d[5] >> 4);
    if (adcT == 0x80000 || adcP == 0x80000) return false; // Measurement skipped / not ready

    int32_t var1 = ((((adcT >> 3) - ((int32_t)calib.T1 << 1))) * calib.T2) >> 11;
    int32_t var2 = (((((adcT >> 4) - (int32_t)calib.T1) * ((adcT >> 4) - (int32_t)calib.T1)) >> 12) * calib.T3) >> 14;
    int32_t tFine = var1 + var2;
    snap.temperature_c = ((tFine * 5 + 128) >> 8) / 100.0f;

    int64_t p1 = (int64_t)tFine - 128000;
    int64_t p2 = p1 * p1 * calib.P6;
    p2 += (p1 * calib.P5) << 17;
    p2 += ((int64_t)calib.P4) << 35;
    p1 = ((p1 * p1 * calib.P3) >> 8) + ((p1 * calib.P2) << 12);
    p1 = ((((int64_t)1) << 47) + p1) * calib.P1 >> 33;
    if (p1 == 0) return false; // Avoid division by zero
    int64_t p = 1048576 - adcP;
    p = (((p << 31) - p2) * 3125) / p1;
    p1 = ((int64_t)calib.P9 * (p >> 13) * (p >> 13)) >> 25;
    p2 = ((int64_t)calib.P8 * p) >> 19;
    p = ((p + p1 + p2) >> 8) + (((int64_t)calib.P7) << 4); // Q24.8 Pa
    snap.pressure_hpa = (p / 256.0f) / 100.0f;
    return true;
  }
}

void Bmp280Sensor::init() {
  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL, I2C_FREQ_HZ);
  Wire.setTimeOut(20);
  lastProbeMs = millis();
  if (!probe()) {
    Serial.println("[ENV] BMP280 not found at 0x76/0x77 — check SDA=GPIO14, SCL=GPIO15, 3V3, GND. Retrying every 10 s.");
  }
}

void Bmp280Sensor::update() {
  uint32_t now = millis();

  if (!snap.present) {
    if (now - lastProbeMs >= RETRY_INTERVAL_MS) {
      lastProbeMs = now;
      probe();
    }
    return;
  }

  if (measuring) {
    if (now - triggerMs < MEASURE_WAIT_MS) return;

    uint8_t status = 0;
    if (!readRegs(snap.i2c_addr, REG_STATUS, &status, 1)) {
      handleFail(now);
      return;
    }
    if ((status & 0x08) != 0) {
      if (now - triggerMs >= MEASURE_TIMEOUT_MS) {
        handleFail(now);
      }
      return;
    }

    measuring = false;
    if (readMeasurement()) {
      lastOkMs = now;
      failCount = 0;
      avgTempSum  += snap.temperature_c;
      avgPressSum += snap.pressure_hpa;
      avgCount++;
    } else {
      handleFail(now);
    }
    return;
  }

  if (now - lastTriggerMs < READ_INTERVAL_MS) return;
  lastTriggerMs = now;

  if (writeReg(REG_CTRL_MEAS, CTRL_MEAS_FORCED)) {
    measuring = true;
    triggerMs = now;
  } else {
    handleFail(now);
  }
}

EnvSnapshot Bmp280Sensor::getSnapshot() {
  EnvSnapshot out = snap;
  out.last_read_age_ms = lastOkMs ? (long)(millis() - lastOkMs) : -1;
  return out;
}

EnvAverage Bmp280Sensor::consumeAverage() {
  EnvAverage out;
  if (avgCount > 0) {
    out.valid         = true;
    out.temperature_c = (float)(avgTempSum / avgCount);
    out.pressure_hpa  = (float)(avgPressSum / avgCount);
    out.sample_count  = avgCount;
    resetAverage();
    return out;
  }
  if (snap.present && !isnan(snap.temperature_c) && !isnan(snap.pressure_hpa)) {
    out.valid         = true;
    out.temperature_c = snap.temperature_c;
    out.pressure_hpa  = snap.pressure_hpa;
    out.sample_count  = 0;
    return out;
  }
  return out;
}

const char* Bmp280Sensor::chipName(uint8_t chipId) {
  switch (chipId) {
    case 0x58: return "BMP280";
    case 0x56:
    case 0x57: return "BMP280 (sample)";
    case 0x60: return "BME280";
    default:   return "unknown";
  }
}
