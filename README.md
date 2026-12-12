# ESP32-CAM • HLK-LD2420 24 GHz Radar Monitor

Modular PlatformIO (Arduino framework) firmware for an **AI-Thinker ESP32-CAM** paired with an **HLK-LD2420** 24 GHz human presence mmWave radar module. It provides wireless **ArduinoOTA** updates, **USB Serial** logging, optional **HTTP event reporting** to an external server (`REPORT_TO_URL`) and **Telegram alerts** (`TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID`), and a **built-in dark-mode Web Dashboard** (`http://<esp32-ip>/`) for live presence/distance monitoring and saving radar gate/timeout settings directly to the LD2420's onboard flash.

## Hardware & Wiring

**Board:** AI-Thinker ESP32-CAM (used purely as an ESP32 MCU — camera and SD card are **not** used).

> **Important:** Power the **HLK-LD2420 from `3.3 V` only** (do **not** connect it to `5 V`).

| LD2420 Pin | ESP32-CAM Pin | Role & Notes |
|---|---|---|
| `3V3` | `3V3` | 3.3 V regulated power |
| `GND` | `GND` | Common ground |
| `OT1` | `GPIO2` (`Serial2` RX) | Radar UART TX → ESP32 RX *(Note: `GPIO2` is a boot-strapping pin; unplug during wired UART flashing if upload fails. OTA is unaffected.)* |
| `RX` | `GPIO4` (`Serial2` TX, pulsed) | ESP32 TX → Radar UART RX *(Held `LOW` during normal operation so the ESP32-CAM white flash LED stays **OFF**; attached as UART TX for only ~100 ms when saving config!)* |
| — | `GPIO33` | Onboard active-LOW red status LED (1 blink / 10 s = radar healthy, 2 blinks / 10 s = waiting for frames) |

## Understanding LD2420 Settings & Behavior

- **Gates (`0` – `15`, ~0.70 m each):** Setting **Max Distance (Gate)** creates a hard outer cutoff (e.g., `Gate 5` ≈ `3.5 m`). Because 24 GHz radio waves pass through wooden doors, glass, and thin drywall, set `Max Gate` slightly shorter than your room's wall/door distance to ignore hallway movement.
- **Clear Delay (seconds):** How long the LD2420 holds `DETECTED` after movement/breathing drops below threshold (factory default is `30 s`; `5 s` clears quickly when leaving a room).
- **Stored in Radar Flash:** Clicking **Apply to LD2420** on the web UI commits `Max Gate` and `Clear Delay` permanently into the LD2420's own onboard flash memory via commands `0x00FF` → `0x0007` → `0x00FE` and verifies the hardware ACK.
- **Two-Threshold Hysteresis:** When `CLEAR`, the radar requires a high **Trigger** threshold (ignoring weak rear PCB back-lobe signals). Once `DETECTED` in front, it drops to a sensitive **Hold/Breathing** threshold until Clear Delay expires.

## Setup & Usage

### 1. Configure Wi-Fi Secrets

Copy `include/secrets.h.example` to `include/secrets.h` and set your Wi-Fi credentials:

```bash
cp include/secrets.h.example include/secrets.h
```

```cpp
#define WIFI_SSID "your-wifi-ssid"
#define WIFI_PASS "your-wifi-password"

// Optional: external event collector URL, device telemetry override & Telegram alerts
// #define REPORT_TO_URL      "http://192.168.1.10:8080/api/radar"
// #define DEVICE_ID          "esp32cam-ld2420"
// #define HEALTH_REPORT_URL  "http://192.168.1.10:8080/api/heartbeat"
// #define TELEGRAM_BOT_TOKEN "123456:ABC-your-token"
// #define TELEGRAM_CHAT_ID   "123456789"
```

### 2. Build & Flash (PlatformIO)

- **First wired flash (USB-to-TTL / CH340):** Temporarily comment out `upload_protocol = espota` and `upload_port` in `platformio.ini`, ground `IO0`, flash, then remove the `IO0` jumper and reboot.
- **Wireless OTA updates:** Set `upload_port` in `platformio.ini` to your ESP32's IP (`esp32cam-ld2420`) and run:
  ```bash
  pio run               # compile check
  pio run -t upload     # wireless OTA upload
  pio device monitor    # 115200 baud serial monitor
  ```

### 3. Open the Live Web UI

Browse to **`http://<esp32-ip>/`** (printed on Serial at boot, or check your router DHCP lease) to monitor live presence/distance, toggle `115200` ↔ `256000` baud, and save `Max Gate` / `Clear Delay` settings.

## Event Collector Server (`server/`)

A lightweight **Node.js 22 + Express + SQLite** Docker service in `server/` receives radar events (`POST /api/radar`) and 60-second device health heartbeats (`POST /api/heartbeat`) from the ESP32, persisting them into a named Docker volume (`ld2420_radar_data`) with a live Bootstrap 5.3 + Chart.js pattern dashboard.

- **Deploy via Arcane (GitOps on Proxmox):**
  1. Connect your GitHub repository in **Arcane**.
  2. Set the Compose file path to **`server/docker-compose.yml`** (with directory sync enabled so `Dockerfile`, `package.json`, `src/`, and `public/` are synced alongside it).
  3. *(Optional)* Set `HOST_PORT` or `TZ` in Arcane's Project `.env` editor (defaults: `8080`, `Asia/Ho_Chi_Minh`).
  4. Click **Deploy** — Arcane builds the image locally and mounts the `ld2420_radar_data` volume.
- **Deploy manually via CLI:**
  ```bash
  cd server
  docker compose up -d --build
  ```

## Notes

> This project (ESP32-CAM firmware, Node.js/SQLite pattern server, and DevOps setup) was developed iteratively with the assistance of AI.
