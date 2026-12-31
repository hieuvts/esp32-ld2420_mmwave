# AGENTS.md — ESP32-CAM + HLK-LD2420 Radar Monitor

Concise project instructions for coding agents working in this repository.

## 1. Repository Layout

- `platformio.ini` — AI-Thinker `esp32cam` config, `min_spiffs.csv` partitions (required for OTA headroom), `ArduinoJson@^7.3.0`, and `espota` upload settings.
- `include/` + `src/` — Modular C++ namespaces:
  - `radar_types.h` — Shared `RadarSnapshot` and `RadarConfig` data structures.
  - `NetworkManager` (`network_manager.h/.cpp`) — Wi-Fi STA connection, 10 s non-blocking auto-reconnect, NTP sync, and `ArduinoOTA` (`esp32cam-ld2420`).
  - `StatusLed` (`status_led.h/.cpp`) — Onboard active-LOW red LED (`GPIO33`): blocking `blink()` for `setup()` boot signals and non-blocking 10 s heartbeat (`1x` healthy / `2x` radar fault).
  - `Ld2420Sensor` (`ld2420_sensor.h/.cpp`) — Non-blocking UART2 parser (ASCII `ON`/`OFF`/`Range <cm>` + binary `F4 F3 F2 F1 ... F8 F7 F6 F5`), `115200` ↔ `256000` auto-baud, recent-frame ring buffer, and transient-TX hardware config writer (`applyConfig`).
  - `WebDashboard` (`web_dashboard.h/.cpp`) — Port-80 `WebServer` serving the dark-mode live UI (`GET /`), `GET /api/status`, `POST /api/baud`, and `POST /api/config`.
  - `ConsoleLogger` (`console_logger.h/.cpp`) — Serial banner, throttled radar event output, and `'b'` hotkey baud toggle.
  - `HttpService` (`http_service.h/.cpp`) — Optional outbound HTTP client: non-blocking queue that POSTs state-change events to an external server at `REPORT_TO_URL`, plus Telegram alerts on a background task (each active only if its macros are defined in `include/secrets.h`).
  - `DeviceHealth` (`device_health.h/.cpp`) — Standalone, reusable ESP32 telemetry module (`esp_timer` 1 s CPU sampler + non-blocking `update()` in `loop()`) that POSTs 60 s stats (`cpu0_pct`, `cpu1_pct`, `free_heap_kb`, `min_heap_kb`, `rssi_dbm`, `uptime_s`, `reset_reason`, plus `env_temp_c` and `env_pressure_hpa` when `Bmp280Sensor` is present) to `HEALTH_REPORT_URL` (or auto-derives `/api/heartbeat` from `REPORT_TO_URL`).
  - `Bmp280Sensor` (`bmp280_sensor.h/.cpp`) — Self-contained BMP280/BME280 I2C driver (`SDA=GPIO14`, `SCL=GPIO15`, addr `0x76`/`0x77`, chip-ID detect), normal-mode (`1000 ms` standby, `IIR x4`, `osrs_t x2`, `osrs_p x8`) reads every 2 s, 10 s re-probe; exposed as `env` in `/api/status`, `0.01`-precision dashboard cards, and 60 s `/api/heartbeat` posts.
- `server/` — Node.js 22 + Express + `node:sqlite` collector (`POST /api/radar`, `POST/GET /api/heartbeat`, `GET /api/patterns`) and Chart.js dashboard (`public/`). Note: `device_health` (which stores both 60 s MCU stats and BMP280 `env_temp_c` / `env_pressure_hpa`) currently uses an **implicit 30-day rolling retention** (`HEALTH_RETENTION_DAYS = 30` in `server/src/db.js`); `radar_events` have no automatic expiry. Keep `HEALTH_RETENTION_DAYS` in `server/src/db.js` as the single place to tune or split retention later.
- `include/secrets.h` — Gitignored local secrets (`WIFI_SSID`, `WIFI_PASS`, optional `REPORT_TO_URL`, `DEVICE_ID`, `HEALTH_REPORT_URL`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`); template in `include/secrets.h.example`.

## 2. Build, Flash & Monitor Commands

Run from this project root:
```bash
pio run               # compile check
pio run -t upload     # wireless OTA flash (configured in platformio.ini)
pio device monitor    # 115200 baud USB serial monitor
```

## 3. Hardware & Firmware Constraints

- **No camera or SD card:** Never initialize `SD_MMC` or camera drivers — they conflict with `GPIO2` / `GPIO4`.
- **3.3 V sensor power:** HLK-LD2420 must be powered from `3.3 V` (never `5 V`).
- **`GPIO4` Flash LED rule (Critical):** On AI-Thinker ESP32-CAM, `GPIO4` drives the high-power white Flash LED (`HIGH = ON`), while UART TX idles `HIGH`. Keep `Serial2` TX detached (`txPin = -1`) and `GPIO4` driven `LOW` during normal monitoring; only attach `GPIO4` as UART2 TX transiently (~100 ms) inside `Ld2420Sensor::applyConfig()`, then immediately detach and drive `GPIO4` `LOW` on every exit path.
- **`GPIO2` Strapping pin:** `GPIO2` (`Serial2` RX ← LD2420 `OT1`) is an ESP32-CAM boot-strapping pin; keep this documented for wired UART flashing.
- **Non-blocking `loop()`:** Never add `delay()` inside `loop()` so `ArduinoOTA.handle()`, `WebDashboard::update()`, UART draining, and `StatusLed::update()` remain responsive. Keep `board_build.partitions = min_spiffs.csv`.

## 4. HLK-LD2420 Protocol Reference

- **UART:** `8N1`, `115200` baud on firmware `v1.5.3+` (`256000` baud on older firmware).
- **Config command framing:** `FD FC FB FA` + `uint16_le length` + `uint16_le cmd` + `payload` + `04 03 02 01`.
  - Enable config (`0x00FF`): payload `02 00` (fallback `01 00`).
  - Write ABD params (`0x0007`): pairs of `(uint16_le reg, uint32_le val)` — `0x0000` (`minGate`), `0x0001` (`maxGate`, ~0.7 m/gate), `0x0004` (`timeoutSec`).
  - End & save to radar flash (`0x00FE`): empty payload.

## 5. Secrets & Git Safety

- Never commit `include/secrets.h` or `.pio/`.
- Never hardcode Wi-Fi credentials or private tokens in tracked files; document any new secret macros in `include/secrets.h.example` and `README.md`.
