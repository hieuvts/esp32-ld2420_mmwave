#pragma once
#include <Arduino.h>

// Standalone, reusable ESP32 telemetry module (zero dependency on radar or dashboard modules).
// Copy device_health.h + device_health.cpp into any ESP32 project:
//   setup(): DeviceHealth::init("my-device", "http://<server>/api/device-health", 60000);
//   loop() : DeviceHealth::update();
namespace DeviceHealth {
  void init(const char* deviceId, const char* endpointUrl, uint32_t intervalMs = 60000);
  void initFromSecrets();
  void update(); // Non-blocking; sends due heartbeat on the main loop thread (avoids multi-task WiFi/TLS collisions)
}
