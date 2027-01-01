#include "device_health.h"
#include "bmp280_sensor.h"
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <esp_freertos_hooks.h>
#include <esp_system.h>
#include <esp_timer.h>

#if __has_include("secrets.h")
#include "secrets.h"
#endif

namespace {
  char gDeviceId[32]     = "esp32";
  char gEndpointUrl[160] = "";
  uint32_t gIntervalSec  = 300;
  bool gStarted          = false;

  // Incremented by each core's FreeRTOS Idle task whenever that core has no work to run
  volatile uint32_t idleTicks0 = 0;
  volatile uint32_t idleTicks1 = 0;

  // Updated once per second by a lightweight esp_timer; consumed by DeviceHealth::update() in loop()
  volatile int latestCpu0Pct   = 0;
  volatile int latestCpu1Pct   = 0;
  volatile bool reportDue      = false;

  uint32_t prev0          = 0;
  uint32_t prev1          = 0;
  uint32_t maxPerSec0     = 1;
  uint32_t maxPerSec1     = 1;
  uint64_t sum0           = 0;
  uint64_t sum1           = 0;
  uint32_t windowSec      = 0;
  bool sentBootReport     = false;
  esp_timer_handle_t tickTimer = nullptr;

  bool idleHook0() {
    idleTicks0++;
    return true;
  }

  bool idleHook1() {
    idleTicks1++;
    return true;
  }

  // Pure integer math every 1s — no network/heap calls in timer context
  void onOneSecondTick(void*) {
    uint32_t cur0 = idleTicks0;
    uint32_t cur1 = idleTicks1;
    uint32_t d0 = cur0 - prev0;
    uint32_t d1 = cur1 - prev1;
    prev0 = cur0;
    prev1 = cur1;

    if (d0 > maxPerSec0) maxPerSec0 = d0;
    if (d1 > maxPerSec1) maxPerSec1 = d1;

    sum0 += d0;
    sum1 += d1;
    windowSec++;

    uint32_t targetSec = sentBootReport ? gIntervalSec : 10;
    if (windowSec >= targetSec) {
      uint64_t cap0 = (uint64_t)maxPerSec0 * windowSec;
      uint64_t cap1 = (uint64_t)maxPerSec1 * windowSec;
      latestCpu0Pct = (cap0 > 0 && sum0 < cap0) ? (int)(100ULL - (sum0 * 100ULL) / cap0) : 0;
      latestCpu1Pct = (cap1 > 0 && sum1 < cap1) ? (int)(100ULL - (sum1 * 100ULL) / cap1) : 0;

      sentBootReport = true;
      sum0 = 0;
      sum1 = 0;
      windowSec = 0;
      reportDue = true;
    }
  }

  const char* resetReasonLabel(esp_reset_reason_t r) {
    switch (r) {
      case ESP_RST_POWERON:   return "POWERON";
      case ESP_RST_SW:        return "SW_REBOOT";
      case ESP_RST_PANIC:     return "PANIC";
      case ESP_RST_INT_WDT:   return "INT_WDT";
      case ESP_RST_TASK_WDT:  return "TASK_WDT";
      case ESP_RST_WDT:       return "OTHER_WDT";
      case ESP_RST_DEEPSLEEP: return "DEEPSLEEP";
      case ESP_RST_BROWNOUT:  return "BROWNOUT";
      case ESP_RST_SDIO:      return "SDIO";
      default:                return "UNKNOWN";
    }
  }
}

void DeviceHealth::init(const char* deviceId, const char* endpointUrl, uint32_t intervalMs) {
  if (gStarted || !endpointUrl || endpointUrl[0] == '\0') {
    return;
  }

  if (deviceId && deviceId[0] != '\0') {
    strncpy(gDeviceId, deviceId, sizeof(gDeviceId) - 1);
    gDeviceId[sizeof(gDeviceId) - 1] = '\0';
  }
  strncpy(gEndpointUrl, endpointUrl, sizeof(gEndpointUrl) - 1);
  gEndpointUrl[sizeof(gEndpointUrl) - 1] = '\0';

  gIntervalSec = (intervalMs >= 5000) ? (intervalMs / 1000) : 5;
  gStarted = true;

  esp_register_freertos_idle_hook_for_cpu(idleHook0, 0);
  esp_register_freertos_idle_hook_for_cpu(idleHook1, 1);

  prev0 = idleTicks0;
  prev1 = idleTicks1;

  esp_timer_create_args_t timerArgs = {};
  timerArgs.callback = &onOneSecondTick;
  timerArgs.name     = "dev_health_1s";
  if (esp_timer_create(&timerArgs, &tickTimer) == ESP_OK) {
    esp_timer_start_periodic(tickTimer, 1000000ULL); // 1,000,000 us = 1s
  }

  Serial.printf("[Health] Telemetry active -> %s (every %lus, id=%s)\n",
                gEndpointUrl, (unsigned long)gIntervalSec, gDeviceId);
}

void DeviceHealth::initFromSecrets() {
  const char* devId =
#ifdef DEVICE_ID
    DEVICE_ID;
#else
    "esp32cam-ld2420";
#endif

#if defined(HEALTH_REPORT_URL)
  DeviceHealth::init(devId, HEALTH_REPORT_URL, 300000);
#elif defined(REPORT_TO_URL)
  String derived = String(REPORT_TO_URL);
  int idx = derived.indexOf("/api/radar");
  if (idx > 0) {
    derived = derived.substring(0, idx) + "/api/heartbeat";
    DeviceHealth::init(devId, derived.c_str(), 300000);
  }
#endif
}

void DeviceHealth::update() {
  if (!gStarted || !reportDue) {
    return;
  }
  reportDue = false;

  if (WiFi.status() != WL_CONNECTED || gEndpointUrl[0] == '\0') {
    return;
  }

  JsonDocument doc;
  doc["device_id"]     = gDeviceId;
  doc["uptime_s"]      = (uint32_t)(esp_timer_get_time() / 1000000ULL);
  doc["free_heap_kb"]  = (uint32_t)(ESP.getFreeHeap() / 1024);
  doc["min_heap_kb"]   = (uint32_t)(ESP.getMinFreeHeap() / 1024);
  doc["free_psram_kb"] = (uint32_t)(ESP.getFreePsram() / 1024);
  doc["rssi_dbm"]      = WiFi.RSSI();
  doc["cpu0_pct"]      = (int)latestCpu0Pct;
  doc["cpu1_pct"]      = (int)latestCpu1Pct;
  doc["reset_reason"]  = resetReasonLabel(esp_reset_reason());

  EnvAverage env = Bmp280Sensor::consumeAverage();
  if (env.valid && !isnan(env.temperature_c) && !isnan(env.pressure_hpa)) {
    doc["env_temp_c"]       = serialized(String(env.temperature_c, 2));
    doc["env_pressure_hpa"] = serialized(String(env.pressure_hpa, 2));
  }

  String payload;
  serializeJson(doc, payload);

  bool isHttps = strncmp(gEndpointUrl, "https://", 8) == 0;
  uint16_t timeoutMs = isHttps ? 2500 : 400;

  HTTPClient http;
  http.setConnectTimeout(timeoutMs);
  http.setTimeout(timeoutMs);

  int code = -1;
  if (isHttps) {
    WiFiClientSecure secureClient;
    secureClient.setInsecure();
    if (http.begin(secureClient, gEndpointUrl)) {
      http.addHeader("Content-Type", "application/json");
      code = http.POST(payload);
      http.end();
    }
  } else {
    WiFiClient plainClient;
    if (http.begin(plainClient, gEndpointUrl)) {
      http.addHeader("Content-Type", "application/json");
      code = http.POST(payload);
      http.end();
    }
  }

  if (code < 200 || code >= 300) {
    Serial.printf("[Health] POST failed (%d)\n", code);
  }
}
