#include <Arduino.h>
#include "console_logger.h"
#include "network_manager.h"
#include "status_led.h"
#include "ld2420_sensor.h"
#include "web_dashboard.h"
#include "http_service.h"
#include "device_health.h"

void setup() {
  ConsoleLogger::init(115200);
  ConsoleLogger::printBanner();

  StatusLed::init();
  Ld2420Sensor::init(); // Forces GPIO4 LOW immediately so white flash LED stays OFF

  NetworkManager::init();
  HttpService::init();
  DeviceHealth::initFromSecrets();
  WebDashboard::init();

  StatusLed::blink(2);
  Serial.println("[Tip] Press 'b' in Serial Monitor (or click Switch Baud on web UI) to toggle 115200 <-> 256000.\n");
}

void loop() {
  NetworkManager::update();
  Ld2420Sensor::update();
  ConsoleLogger::pollSerialCommands();
  WebDashboard::update();
  HttpService::processQueue();
  DeviceHealth::update();

  StatusLed::setSensorFault(!Ld2420Sensor::isHealthy());
  StatusLed::update();
}
