#include "http_service.h"
#include <WiFi.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <deque>
#include "secrets.h"

#ifdef REPORT_TO_URL
namespace {
  const uint16_t HTTP_TIMEOUT_MS          = 400;
  const unsigned long OFFLINE_COOLDOWN_MS = 5000;
  const size_t MAX_QUEUE_CAPACITY         = 64;

  std::deque<RadarSnapshot> queue;
  unsigned long nextHttpAttempt = 0;

  bool postEvent(const RadarSnapshot& snap) {
    JsonDocument doc;
    doc["timestamp"]   = snap.timestamp;
    doc["presence"]    = snap.presence;
    doc["distance_cm"] = snap.distance_cm;
    doc["mode"]        = snap.mode;

    String payload;
    serializeJson(doc, payload);

    HTTPClient http;
    http.setConnectTimeout(HTTP_TIMEOUT_MS);
    http.setTimeout(HTTP_TIMEOUT_MS);
    http.begin(REPORT_TO_URL);
    http.addHeader("Content-Type", "application/json");

    int code = http.POST(payload);
    http.end();

    if (code >= 200 && code < 300) {
      nextHttpAttempt = 0;
      return true;
    }
    nextHttpAttempt = millis() + OFFLINE_COOLDOWN_MS;
    Serial.printf("[Report] POST failed (%d), backing off 5s...\n", code);
    return false;
  }
}
#endif

#if defined(TELEGRAM_BOT_TOKEN) && defined(TELEGRAM_CHAT_ID)
#include <WiFiClientSecure.h>
namespace {
  struct TgMsg { char text[96]; };
  QueueHandle_t tgQueue = nullptr;
  unsigned long lastTgAlert = 0;
  const unsigned long TG_COOLDOWN_MS = 30000;

  // Runs on its own task so the slow TLS handshake never blocks loop().
  void telegramTask(void*) {
    TgMsg m;
    for (;;) {
      if (xQueueReceive(tgQueue, &m, portMAX_DELAY) != pdTRUE) continue;
      if (WiFi.status() != WL_CONNECTED) continue;
      WiFiClientSecure client;
      client.setInsecure();
      HTTPClient http;
      http.setTimeout(8000);
      String url = String("https://api.telegram.org/bot") + TELEGRAM_BOT_TOKEN + "/sendMessage";
      if (http.begin(client, url)) {
        http.addHeader("Content-Type", "application/json");
        JsonDocument doc;
        doc["chat_id"] = TELEGRAM_CHAT_ID;
        doc["text"] = m.text;
        String body;
        serializeJson(doc, body);
        int code = http.POST(body);
        Serial.printf("[Telegram] sendMessage -> %d\n", code);
        http.end();
      }
    }
  }
}
#endif

void HttpService::init() {
#if defined(TELEGRAM_BOT_TOKEN) && defined(TELEGRAM_CHAT_ID)
  tgQueue = xQueueCreate(4, sizeof(TgMsg));
  xTaskCreate(telegramTask, "telegram", 8192, nullptr, 1, nullptr);
  TgMsg boot;
  snprintf(boot.text, sizeof(boot.text), "ESP32 radar guard online (%s)", WiFi.localIP().toString().c_str());
  xQueueSend(tgQueue, &boot, 0);
#endif
#ifdef REPORT_TO_URL
  queue.clear();
  nextHttpAttempt = 0;
#endif
}

void HttpService::notifyStateChange(const RadarSnapshot& snap) {
#if defined(TELEGRAM_BOT_TOKEN) && defined(TELEGRAM_CHAT_ID)
  // Wait for distance_cm > 0 so ASCII mode ("ON" followed 2ms later by "Range <cm>")
  // reports the actual distance instead of ~0 cm.
  if (snap.presence && snap.distance_cm > 0 && tgQueue && (lastTgAlert == 0 || millis() - lastTgAlert > TG_COOLDOWN_MS)) {
    lastTgAlert = millis();
    TgMsg m;
    snprintf(m.text, sizeof(m.text), "Motion detected, distance ~%d cm", snap.distance_cm);
    xQueueSend(tgQueue, &m, 0);
  }
#endif
#ifdef REPORT_TO_URL
  if (queue.size() >= MAX_QUEUE_CAPACITY) {
    queue.pop_front();
  }
  queue.push_back(snap);
#else
  (void)snap;
#endif
}

void HttpService::processQueue() {
#ifdef REPORT_TO_URL
  if (WiFi.status() != WL_CONNECTED || queue.empty() || millis() < nextHttpAttempt) {
    return;
  }
  if (postEvent(queue.front())) {
    queue.pop_front();
  }
#endif
}
