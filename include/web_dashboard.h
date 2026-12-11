#pragma once

namespace WebDashboard {
  void init();
  void update(); // Non-blocking HTTP request handler; call every loop()
}
