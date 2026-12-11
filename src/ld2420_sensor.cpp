#include "ld2420_sensor.h"
#include "console_logger.h"
#include "http_service.h"
#include <WiFi.h>
#include <time.h>

namespace {
  const int PIN_LD2420_RX       = 2;      // ESP32 RX <- wired to LD2420 OT1 (TX)
  const int PIN_FLASH_LED_OFF   = 4;      // Held LOW during monitoring so white flash LED stays OFF
  const int PIN_LD2420_TX_IDLE  = -1;     // Detached during normal operation
  const int PIN_LD2420_TX_CFG   = 4;      // Attached transiently (~100 ms) when writing LD2420 config
  const uint32_t BAUD_PRIMARY   = 115200; // LD2420 firmware v1.5.3+ default
  const uint32_t BAUD_SECONDARY = 256000; // LD2420 older firmware default

  HardwareSerial& radarSerial = Serial2;

  uint32_t currentBaud      = BAUD_PRIMARY;
  bool baudLocked           = false;
  unsigned long baudStartMs = 0;
  uint32_t bytesSinceBaud   = 0;

  uint32_t totalRxBytes     = 0;
  uint32_t validFrames      = 0;
  unsigned long lastFrameMs = 0;

  bool presenceDetected     = false;
  bool hasStateOnce         = false;
  int distanceCm            = 0;
  char lastFrameMode[12]    = "none";
  RadarConfig lastAppliedCfg;

  // Ring buffer of recent parsed frames (for Web Dashboard)
  //
  // Fixed-size storage: only the newest LOG_CAPACITY entries are kept; older ones are
  // overwritten (a "ring"). Each slot is a plain char array instead of an Arduino String,
  // so pushing a log never allocates heap memory and can't fragment it over long uptimes.
  // Total RAM used = LOG_CAPACITY * LOG_ENTRY_LEN = 16 * 112 = 1792 bytes, constant.
  const size_t LOG_CAPACITY  = 16;   // number of entries kept
  const size_t LOG_ENTRY_LEN = 112;  // bytes per entry incl. '\0'; longer text is truncated
  char recentLogs[LOG_CAPACITY][LOG_ENTRY_LEN];
  size_t logWriteIdx = 0;  // slot that the NEXT entry will be written to
  size_t logCount    = 0;  // how many slots hold valid data (stops growing at LOG_CAPACITY)

  void pushLog(const String& entry) {
    // Prefix every entry with uptime, e.g. "[12.345s] "
    unsigned long now = millis();
    // snprintf truncates safely if the entry doesn't fit in LOG_ENTRY_LEN
    snprintf(recentLogs[logWriteIdx], LOG_ENTRY_LEN, "[%lu.%03lus] %s",
             now / 1000, now % 1000, entry.c_str());
    // Advance the write position; wrap to 0 at the end so the oldest entry is overwritten
    logWriteIdx = (logWriteIdx + 1) % LOG_CAPACITY;
    if (logCount < LOG_CAPACITY) {
      logCount++;
    }
  }

  // ASCII Line Parser ("ON", "OFF", "Range 125")
  char asciiBuf[96];
  size_t asciiLen = 0;

  // Binary Report Frame Parser (F4 F3 F2 F1 [len_lo len_hi] [payload...] F8 F7 F6 F5)
  enum class BinState { HDR0, HDR1, HDR2, HDR3, LEN0, LEN1, PAYLOAD, FTR0, FTR1, FTR2, FTR3 };
  BinState binState = BinState::HDR0;
  uint16_t binLen   = 0;
  uint16_t binIdx   = 0;
  uint8_t binPayload[64];

  // Throttling state for outbound HTTP reporting during active presence
  const unsigned long REPORT_INTERVAL_MS = 2000; // sample every 2s while occupied
  const int CLOSER_STEP_CM               = 30;   // report immediately if person moves >=30cm closer
  unsigned long lastReportMs             = 0;
  int visitMinDistCm                     = 0;    // closest non-zero distance reported in current visit

  void recordDetection(bool present, int distCm, const char* modeLabel, const String& rawText) {
    unsigned long now = millis();
    bool stateChanged = (!hasStateOnce) || (present != presenceDetected);
    presenceDetected  = present;
    hasStateOnce      = true;
    distanceCm        = distCm;
    strncpy(lastFrameMode, modeLabel, sizeof(lastFrameMode) - 1);
    lastFrameMode[sizeof(lastFrameMode) - 1] = '\0';

    validFrames++;
    baudLocked  = true;
    lastFrameMs = now;
    pushLog(rawText);

    RadarSnapshot snap = Ld2420Sensor::getSnapshot();
    ConsoleLogger::logDetection(snap);

    // Decide whether to push an event to HttpService:
    //  1) Always report on state change (ON <-> OFF). Zero traffic while idle/OFF.
    //  2) While occupied (present && distCm > 0), also report:
    //     - the first real distance reading (ASCII mode sends "ON" at 0 cm before "Range <cm>"),
    //     - whenever someone steps >= 30 cm closer than seen so far in this visit,
    //     - or every 2 seconds so the server can track visit duration & distance patterns.
    bool shouldReport = false;
    if (stateChanged) {
      visitMinDistCm = (present && distCm > 0) ? distCm : 0;
      shouldReport   = true;
    } else if (present && distCm > 0) {
      bool firstRealDist = (visitMinDistCm == 0);
      bool steppedCloser = (distCm + CLOSER_STEP_CM <= visitMinDistCm);
      bool intervalDue   = (now - lastReportMs >= REPORT_INTERVAL_MS);
      if (firstRealDist || steppedCloser || intervalDue) {
        if (visitMinDistCm == 0 || distCm < visitMinDistCm) {
          visitMinDistCm = distCm;
        }
        shouldReport = true;
      }
    }

    if (shouldReport) {
      lastReportMs = now;
      HttpService::notifyStateChange(snap);
    }
  }

  void feedAsciiParser(uint8_t b) {
    if (b == '\r' || b == '\n') {
      if (asciiLen > 0) {
        asciiBuf[asciiLen] = '\0';

        char* s = asciiBuf;
        while (*s == ' ') s++;
        size_t len = strlen(s);
        while (len > 0 && s[len - 1] == ' ') {
          s[--len] = '\0';
        }

        if (strcmp(s, "ON") == 0) {
          recordDetection(true, distanceCm, "ASCII", "ON");
        } else if (strcmp(s, "OFF") == 0) {
          recordDetection(false, 0, "ASCII", "OFF");
        } else if (strncmp(s, "Range ", 6) == 0) {
          int cm = atoi(s + 6);
          if (cm >= 0 && cm <= 2000) {
            recordDetection(true, cm, "ASCII", String(s));
          }
        } else if (len > 0) {
          pushLog(String("RAW: ") + String(s));
          Serial.printf("[LD2420 | RAW] %s\n", s);
        }
        asciiLen = 0;
      }
      return;
    }

    if (b >= 0x20 && b <= 0x7E) {
      if (asciiLen < sizeof(asciiBuf) - 1) {
        asciiBuf[asciiLen++] = (char)b;
      } else {
        asciiLen = 0;
      }
    } else {
      asciiLen = 0;
    }
  }

  void feedBinaryParser(uint8_t b) {
    switch (binState) {
      case BinState::HDR0: binState = (b == 0xF4) ? BinState::HDR1 : BinState::HDR0; break;
      case BinState::HDR1: binState = (b == 0xF3) ? BinState::HDR2 : (b == 0xF4 ? BinState::HDR1 : BinState::HDR0); break;
      case BinState::HDR2: binState = (b == 0xF2) ? BinState::HDR3 : (b == 0xF4 ? BinState::HDR1 : BinState::HDR0); break;
      case BinState::HDR3: binState = (b == 0xF1) ? BinState::LEN0 : (b == 0xF4 ? BinState::HDR1 : BinState::HDR0); break;
      case BinState::LEN0:
        binLen   = b;
        binState = BinState::LEN1;
        break;
      case BinState::LEN1:
        binLen |= ((uint16_t)b << 8);
        if (binLen >= 3 && binLen <= sizeof(binPayload)) {
          binIdx   = 0;
          binState = BinState::PAYLOAD;
        } else {
          binState = BinState::HDR0;
        }
        break;
      case BinState::PAYLOAD:
        binPayload[binIdx++] = b;
        if (binIdx >= binLen) {
          binState = BinState::FTR0;
        }
        break;
      case BinState::FTR0: binState = (b == 0xF8) ? BinState::FTR1 : BinState::HDR0; break;
      case BinState::FTR1: binState = (b == 0xF7) ? BinState::FTR2 : BinState::HDR0; break;
      case BinState::FTR2: binState = (b == 0xF6) ? BinState::FTR3 : BinState::HDR0; break;
      case BinState::FTR3:
        if (b == 0xF5) {
          bool present = (binPayload[0] != 0);
          int cm       = present ? (int)(binPayload[1] | ((uint16_t)binPayload[2] << 8)) : 0;
          char msg[40];
          snprintf(msg, sizeof(msg), "BIN %s (%d cm)", present ? "ON" : "OFF", cm);
          recordDetection(present, cm, "BINARY", String(msg));
        }
        binState = BinState::HDR0;
        break;
    }
  }

  void startUartRxOnly(uint32_t baud) {
    currentBaud    = baud;
    baudStartMs    = millis();
    bytesSinceBaud = 0;
    asciiLen       = 0;
    binState       = BinState::HDR0;

    radarSerial.end();
    delay(20);
    radarSerial.begin(currentBaud, SERIAL_8N1, PIN_LD2420_RX, PIN_LD2420_TX_IDLE);
    pinMode(PIN_FLASH_LED_OFF, OUTPUT);
    digitalWrite(PIN_FLASH_LED_OFF, LOW);

    Serial.printf("[LD2420] UART2 active at %lu baud (RX=GPIO%d <- OT1, TX=disabled / GPIO4 LOW)\n",
                  (unsigned long)currentBaud, PIN_LD2420_RX);
    pushLog(String("UART active at ") + String(currentBaud) + " baud");
  }

  bool waitCmdAck(uint8_t cmdLo, uint8_t ackHi, unsigned long timeoutMs) {
    uint8_t buf[64];
    size_t n = 0;
    unsigned long t0 = millis();
    while (millis() - t0 < timeoutMs) {
      while (radarSerial.available() > 0) {
        uint8_t b = (uint8_t)radarSerial.read();
        if (n < sizeof(buf)) {
          buf[n++] = b;
        } else {
          memmove(buf, buf + 1, sizeof(buf) - 1);
          buf[sizeof(buf) - 1] = b;
        }
        if (n >= 14 &&
            buf[n - 4] == 0x04 && buf[n - 3] == 0x03 &&
            buf[n - 2] == 0x02 && buf[n - 1] == 0x01) {
          for (size_t i = 0; i + 10 <= n; i++) {
            if (buf[i] == 0xFD && buf[i + 1] == 0xFC && buf[i + 2] == 0xFB && buf[i + 3] == 0xFA) {
              if (buf[i + 6] == cmdLo && buf[i + 7] == ackHi &&
                  buf[i + 8] == 0x00 && buf[i + 9] == 0x00) {
                return true;
              }
            }
          }
        }
      }
      delay(1);
    }
    return false;
  }
}

void Ld2420Sensor::init() {
  pinMode(PIN_FLASH_LED_OFF, OUTPUT);
  digitalWrite(PIN_FLASH_LED_OFF, LOW);
  startUartRxOnly(BAUD_PRIMARY);
}

void Ld2420Sensor::toggleBaud() {
  baudLocked = false;
  uint32_t next = (currentBaud == BAUD_PRIMARY) ? BAUD_SECONDARY : BAUD_PRIMARY;
  startUartRxOnly(next);
}

void Ld2420Sensor::update() {
  int maxBytesThisTick = 256;
  while (radarSerial.available() > 0 && maxBytesThisTick-- > 0) {
    uint8_t b = (uint8_t)radarSerial.read();
    totalRxBytes++;
    bytesSinceBaud++;

    feedAsciiParser(b);
    feedBinaryParser(b);
  }

  unsigned long now = millis();
  if (!baudLocked && bytesSinceBaud >= 24 && (now - baudStartMs >= 4000)) {
    Serial.printf("[LD2420] Received %lu raw bytes at %lu baud with 0 valid frames — switching baud...\n",
                  (unsigned long)bytesSinceBaud, (unsigned long)currentBaud);
    toggleBaud();
  }

  static unsigned long lastDiagMs = 0;
  if (validFrames == 0 && (now - lastDiagMs >= 5000)) {
    lastDiagMs = now;
    Serial.printf("[LD2420] Waiting for valid frames (baud=%lu, rxBytes=%lu, IP=%s)...\n",
                  (unsigned long)currentBaud, (unsigned long)totalRxBytes,
                  WiFi.localIP().toString().c_str());
  }
}

bool Ld2420Sensor::isHealthy() {
  return (validFrames > 0) && (millis() - lastFrameMs < 10000);
}

RadarSnapshot Ld2420Sensor::getSnapshot() {
  RadarSnapshot s;
  time_t nowEpoch = time(nullptr);
  s.timestamp      = (nowEpoch > 1700000000) ? (int64_t)nowEpoch : 0;
  s.presence       = presenceDetected;
  s.distance_cm    = distanceCm;
  s.baud           = currentBaud;
  s.baud_locked    = baudLocked;
  strncpy(s.mode, lastFrameMode, sizeof(s.mode) - 1);
  s.mode[sizeof(s.mode) - 1] = '\0';
  s.rx_bytes       = totalRxBytes;
  s.valid_frames   = validFrames;
  s.last_frame_age_ms = (validFrames > 0) ? (long)(millis() - lastFrameMs) : -1L;
  return s;
}

RadarConfig Ld2420Sensor::getLastAppliedConfig() {
  return lastAppliedCfg;
}

bool Ld2420Sensor::applyConfig(uint8_t minGate, uint8_t maxGate, uint16_t timeoutSec, String& statusOut) {
  if (maxGate > 15) maxGate = 15;
  if (minGate > maxGate) minGate = 0;
  if (timeoutSec < 1) timeoutSec = 1;
  if (timeoutSec > 600) timeoutSec = 600;

  // 1. Temporarily attach GPIO4 as UART2 TX
  radarSerial.end();
  delay(10);
  radarSerial.begin(currentBaud, SERIAL_8N1, PIN_LD2420_RX, PIN_LD2420_TX_CFG);
  delay(15);
  while (radarSerial.available() > 0) radarSerial.read();

  // 2. Enter Config Mode (0x00FF) — try protocol v2 (0x0002), fallback to v1 (0x0001)
  bool enabled = false;
  const uint8_t versions[2] = { 0x02, 0x01 };
  for (uint8_t ver : versions) {
    const uint8_t enablePkt[14] = {
      0xFD, 0xFC, 0xFB, 0xFA,
      0x04, 0x00,
      0xFF, 0x00,
      ver,  0x00,
      0x04, 0x03, 0x02, 0x01
    };
    radarSerial.write(enablePkt, sizeof(enablePkt));
    radarSerial.flush();
    if (waitCmdAck(0xFF, 0x01, 70)) {
      enabled = true;
      break;
    }
  }

  // 3. Write ABD Parameters (0x0007): reg 0x0000 (minGate), reg 0x0001 (maxGate), reg 0x0004 (timeoutSec)
  bool wrote = false;
  if (enabled) {
    const uint8_t writePkt[30] = {
      0xFD, 0xFC, 0xFB, 0xFA,
      0x14, 0x00,
      0x07, 0x00,
      0x00, 0x00, minGate, 0x00, 0x00, 0x00,
      0x01, 0x00, maxGate, 0x00, 0x00, 0x00,
      0x04, 0x00, (uint8_t)(timeoutSec & 0xFF), (uint8_t)((timeoutSec >> 8) & 0xFF), 0x00, 0x00,
      0x04, 0x03, 0x02, 0x01
    };
    radarSerial.write(writePkt, sizeof(writePkt));
    radarSerial.flush();
    wrote = waitCmdAck(0x07, 0x01, 80);
  }

  // 4. Exit Config Mode (0x00FE) so LD2420 commits to onboard flash and resumes streaming
  const uint8_t disablePkt[12] = {
    0xFD, 0xFC, 0xFB, 0xFA,
    0x02, 0x00,
    0xFE, 0x00,
    0x04, 0x03, 0x02, 0x01
  };
  radarSerial.write(disablePkt, sizeof(disablePkt));
  radarSerial.flush();
  bool closed = waitCmdAck(0xFE, 0x01, 70);

  // 5. Immediately detach GPIO4 TX and force white flash LED back OFF
  radarSerial.end();
  delay(10);
  radarSerial.begin(currentBaud, SERIAL_8N1, PIN_LD2420_RX, PIN_LD2420_TX_IDLE);
  pinMode(PIN_FLASH_LED_OFF, OUTPUT);
  digitalWrite(PIN_FLASH_LED_OFF, LOW);
  asciiLen = 0;
  binState = BinState::HDR0;

  if (enabled && wrote) {
    lastAppliedCfg.min_gate  = minGate;
    lastAppliedCfg.max_gate  = maxGate;
    lastAppliedCfg.timeout_s = timeoutSec;

    char buf[96];
    snprintf(buf, sizeof(buf), "Config saved! Gates %u..%u (~%.1fm), Delay %us (closeAck=%d)",
             minGate, maxGate, maxGate * 0.7f, timeoutSec, closed ? 1 : 0);
    statusOut = String(buf);
    Serial.printf("[LD2420] %s\n", buf);
    pushLog(statusOut);
    return true;
  }

  statusOut = enabled
    ? "Entered config mode, but parameter write ACK timed out."
    : "No ACK from LD2420 — check GPIO4 -> LD2420 RX wire and baud rate.";
  Serial.printf("[LD2420] Config failed: %s\n", statusOut.c_str());
  pushLog(String("CFG ERR: ") + statusOut);
  return false;
}

size_t Ld2420Sensor::getLogCount() {
  return logCount;
}

// newestOffset 0 = most recent entry, 1 = the one before, ... up to logCount-1.
String Ld2420Sensor::getLogAt(size_t newestOffset) {
  if (newestOffset >= logCount) {
    return String();  // out of range -> empty
  }
  // logWriteIdx points at the next free slot, so the newest entry is one slot behind it.
  // Adding LOG_CAPACITY before subtracting avoids unsigned underflow when wrapping.
  size_t idx = (logWriteIdx + LOG_CAPACITY - 1 - newestOffset) % LOG_CAPACITY;
  return recentLogs[idx];
}
