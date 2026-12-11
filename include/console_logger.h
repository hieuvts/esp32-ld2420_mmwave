#pragma once
#include "radar_types.h"

namespace ConsoleLogger {
  void init(unsigned long baud = 115200);
  void printBanner();
  void logDetection(const RadarSnapshot& snap);
  void pollSerialCommands(); // Press 'b' in Serial Monitor to toggle 115200 <-> 256000 baud
}
