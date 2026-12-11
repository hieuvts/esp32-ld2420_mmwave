#pragma once
#include <Arduino.h>

// Standalone, reusable ESP32 telemetry module (zero dependency on radar or dashboard modules).
// Copy device_health.h + device_health.cpp into any ESP32 project and call DeviceHealth::init(...).
namespace DeviceHealth {
  // Starts a low-priority FreeRTOS task that reports CPU%, free heap, Wi-Fi RSSI, uptime,
  // die temperature, and reset reason to `endpointUrl` every `intervalMs`.
  void init(const char* deviceId, const char* endpointUrl, uint32_t intervalMs = 60000);

  // Convenience helper for this repo: uses HEALTH_REPORT_URL if defined in secrets.h,
  // or automatically derives "/api/device-health" from REPORT_TO_URL.
  void initFromSecrets();
}
