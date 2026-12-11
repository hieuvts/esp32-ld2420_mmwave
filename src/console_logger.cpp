#include "console_logger.h"
#include "ld2420_sensor.h"
#include <Arduino.h>

namespace {
  bool hasLoggedOnce         = false;
  bool lastLoggedPresence    = false;
  unsigned long lastPrintMs  = 0;
}

void ConsoleLogger::init(unsigned long baud) {
  Serial.begin(baud);
  delay(400);
}

void ConsoleLogger::printBanner() {
  Serial.println("\n==========================================");
  Serial.println("   ESP32-CAM • HLK-LD2420 Radar Monitor   ");
  Serial.println("==========================================");
}

void ConsoleLogger::logDetection(const RadarSnapshot& snap) {
  if (snap.valid_frames == 0) {
    return;
  }
  unsigned long now = millis();
  bool stateChanged = (!hasLoggedOnce) || (snap.presence != lastLoggedPresence);
  if (stateChanged || (now - lastPrintMs >= 500)) {
    Serial.printf("[LD2420 | %s] Presence: %-3s | Distance: %d cm | Frames: %lu\n",
                  snap.mode,
                  snap.presence ? "ON" : "OFF",
                  snap.distance_cm,
                  (unsigned long)snap.valid_frames);
    lastLoggedPresence = snap.presence;
    hasLoggedOnce      = true;
    lastPrintMs        = now;
  }
}

void ConsoleLogger::pollSerialCommands() {
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == 'b' || c == 'B') {
      Ld2420Sensor::toggleBaud();
    }
  }
}
