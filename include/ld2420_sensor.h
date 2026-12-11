#pragma once
#include <Arduino.h>
#include "radar_types.h"

namespace Ld2420Sensor {
  void init();
  void update(); // Non-blocking UART2 drain & auto-baud check; call every loop()
  void toggleBaud();
  bool isHealthy();
  RadarSnapshot getSnapshot();
  RadarConfig getLastAppliedConfig();

  // Pulses GPIO4 TX for ~100 ms to write config to LD2420 flash, verifies ACK, then forces GPIO4 LOW
  bool applyConfig(uint8_t minGate, uint8_t maxGate, uint16_t timeoutSec, String& statusOut);

  // Recent parsed frame ring buffer (newest first: index 0 = newest)
  size_t getLogCount();
  String getLogAt(size_t newestOffset);
}
