#pragma once

namespace StatusLed {
  void init();
  void blink(int count, int onMs = 120, int offMs = 150); // Blocking boot signal (setup() only)
  void setSensorFault(bool hasFault);
  void update(); // Non-blocking 10s heartbeat; call every loop()
}
