#pragma once
#include <Arduino.h>

// Self-contained Bosch BMP280 / BME280 I2C driver (temperature + pressure only).
// Wiring: SDA = GPIO14, SCL = GPIO15, SDO -> GND (0x76) or 3V3 (0x77); both addresses are probed.
// Sensor runs in FORCED mode; update() triggers a sample every 60 s (non-blocking) and
// re-probes every 10 s if the sensor is missing. Samples accumulate for heartbeat averaging.
struct EnvSnapshot {
  bool    present       = false;
  uint8_t chip_id       = 0;      // 0x58 = BMP280, 0x60 = BME280, 0x56/0x57 = BMP280 samples
  uint8_t i2c_addr      = 0;
  float   temperature_c = NAN;
  float   pressure_hpa  = NAN;
  long    last_read_age_ms = -1;
};

struct EnvAverage {
  bool     valid         = false;
  float    temperature_c = NAN;
  float    pressure_hpa  = NAN;
  uint16_t sample_count  = 0;
};

namespace Bmp280Sensor {
  void init();
  void update(); // Call every loop()
  EnvSnapshot getSnapshot();
  EnvAverage consumeAverage(); // Returns average since last call and resets accumulator
  const char* chipName(uint8_t chipId);
}
