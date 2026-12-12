#include "http_service.h"
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <deque>
#include "secrets.h"

#ifdef REPORT_TO_URL
namespace {
  const uint16_t HTTP_TIMEOUT_PLAIN_MS    = 400;
  const uint16_t HTTP_TIMEOUT_TLS_MS      = 2500;
  const unsigned long OFFLINE_COOLDOWN_MS = 5000;
  const size_t MAX_QUEUE_CAPACITY         = 64;

  std::deque<RadarSnapshot> queue;
  unsigned long nextHttpAttempt = 0;

  // Persistent client reused across all samples of an active visit (HTTP Keep-Alive),
  // then closed once "OFF" flushes so TLS buffers (~51 KB) return to free RAM while idle.
  WiFiClient plainClient;
  WiFiClientSecure secureClient;
  HTTPClient reportHttp;
  bool sessionOpen = false;

  void closeSession() {
    if (sessionOpen) {
      reportHttp.end();
      sessionOpen = false;
    }
  }

  bool ensureSession() {
    if (sessionOpen) {
      return true;
    }
    bool isHttps = strncmp(REPORT_TO_URL, "https://", 8) == 0;
    uint16_t timeoutMs = isHttps ? HTTP_TIMEOUT_TLS_MS : HTTP_TIMEOUT_PLAIN_MS;

    reportHttp.setReuse(true);
    reportHttp.setConnectTimeout(timeoutMs);
    reportHttp.setTimeout(timeoutMs);

    if (isHttps) {
      secureClient.setInsecure();
      sessionOpen = reportHttp.begin(secureClient, REPORT_TO_URL);
    } else {
      sessionOpen = reportHttp.begin(plainClient, REPORT_TO_URL);
    }
    return sessionOpen;
  }

  bool postEvent(const RadarSnapshot& snap) {
    JsonDocument doc;
    doc["timestamp"]   = snap.timestamp;
    doc["presence"]    = snap.presence;
    doc["distance_cm"] = snap.distance_cm;
    doc["mode"]        = snap.mode;

    String payload;
    serializeJson(doc, payload);

    if (!ensureSession()) {
      nextHttpAttempt = millis() + OFFLINE_COOLDOWN_MS;
      return false;
    }

    reportHttp.addHeader("Content-Type", "application/json");
    int code = reportHttp.POST(payload);

    // If a reused Keep-Alive socket was closed upstream, reconnect once transparently
    if (code < 0) {
      closeSession();
      if (ensureSession()) {
        reportHttp.addHeader("Content-Type", "application/json");
        code = reportHttp.POST(payload);
      }
    }

    if (code >= 200 && code < 300) {
      nextHttpAttempt = 0;
      return true;
    }

    closeSession();
    nextHttpAttempt = millis() + OFFLINE_COOLDOWN_MS;
    Serial.printf("[Report] POST failed (%d), backing off 5s...\n", code);
    return false;
  }
}
#endif

#if defined(TELEGRAM_BOT_TOKEN) && defined(TELEGRAM_CHAT_ID)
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
  closeSession();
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
  if (WiFi.status() != WL_CONNECTED) {
    closeSession();
    return;
  }
  if (queue.empty() || millis() < nextHttpAttempt) {
    return;
  }
  bool stillPresent = queue.front().presence;
  if (postEvent(queue.front())) {
    queue.pop_front();
    // Free TCP/TLS socket once the visit ends ("OFF") and queue is empty
    if (!stillPresent && queue.empty()) {
      closeSession();
    }
  }
#endif
}
