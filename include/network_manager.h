#pragma once

namespace NetworkManager {
  void init();
  void update(); // Handles ArduinoOTA and automatic 10s Wi-Fi reconnect
}
