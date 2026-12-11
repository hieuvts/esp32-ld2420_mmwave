#pragma once
#include <Arduino.h>

struct RadarConfig {
  uint8_t min_gate   = 0; // Gate 0..15 (~0.70 m per gate)
  uint8_t max_gate   = 5; // Default Gate 5 (~3.5 m)
  uint16_t timeout_s = 5; // Clear / unoccupied hold delay (seconds)
};

struct RadarSnapshot {
  int64_t timestamp        = 0; // Unix epoch seconds (0 if NTP unsynced)
  bool presence            = false;
  int distance_cm          = 0;
  uint32_t baud            = 115200;
  bool baud_locked         = false;
  char mode[12]            = "none";
  uint32_t rx_bytes        = 0;
  uint32_t valid_frames    = 0;
  long last_frame_age_ms   = -1;
};
