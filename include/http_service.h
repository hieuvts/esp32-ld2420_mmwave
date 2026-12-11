#pragma once
#include "radar_types.h"

// Optional outbound HTTP client: POSTs state-change events to an external server at
// REPORT_TO_URL (active only when defined in include/secrets.h). Also sends Telegram alerts
// when TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are defined.
namespace HttpService {
  void init();
  void notifyStateChange(const RadarSnapshot& snap);
  void processQueue(); // Non-blocking queue drain; call every loop()
}
