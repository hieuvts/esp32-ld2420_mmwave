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

**BMP280 (temperature + pressure, I2C)** — optional; the firmware auto-detects it at `0x76`/`0x77` and prints the chip ID at boot (`0x58` = BMP280, `0x60` = BME280).

| BMP280 Pin | ESP32-CAM Pin | Role & Notes |
|---|---|---|
| `VCC` | `3V3` | 3.3 V power |
| `GND` | `GND` | Common ground |
| `SDA` | `GPIO14` | I2C data |
| `SCL` | `GPIO15` | I2C clock *(strapping pin; HIGH via pull-up is its normal boot state)* |
| `CSB` | `3V3` (or open if the module pulls it up) | Selects I2C mode |
| `SDO` | `GND` | I2C address `0x76` (`3V3` → `0x77`) |

Readings appear on the dashboard (with `0.01 °C` / `0.01 hPa` precision subtext and session min–max) and under `env` in `GET /api/status`. The sensor runs in normal mode with `1000 ms` standby sleep and `IIR x4` filtering (<2.5% active duty cycle to minimize self-heating), and its `env_temp_c` / `env_pressure_hpa` values are automatically piggybacked onto the 60-second `POST /api/heartbeat` payload when `REPORT_TO_URL` or `HEALTH_REPORT_URL` is configured. Mount the BMP280 a few cm away from the ESP32-CAM so board heat doesn't skew the temperature.

### Full ESP32-CAM GPIO Map

| GPIO | Used by | Notes |
|---|---|---|
| `1` / `3` | USB Serial (UART0) | Logging + wired flashing |
| `2` | LD2420 `OT1` → `Serial2` RX | Boot-strapping pin |
| `4` | LD2420 `RX` (pulsed TX) / Flash LED | Held `LOW` except ~100 ms config writes |
| `14` | BMP280 `SDA` | I2C (`Wire`) |
| `15` | BMP280 `SCL` | Strapping pin; HIGH via pull-up is fine |
| `33` | Onboard red status LED | Not on header |
| `13` | **Free** | Reserved for a future 3 mm indicator LED (`GPIO13 → 220–330 Ω → LED → GND`) |
| `12` | **Free** | Output only — must **not** be pulled HIGH at boot (selects 1.8 V flash → boot failure) |
| `16` | Avoid | PSRAM chip select |
| `0` | Avoid | Boot mode strap + camera XCLK |
| `0, 5, 18, 19, 21, 22, 23, 25, 26, 27, 32, 34, 35, 36, 39` | Camera connector | No overlap with the pins above — the camera module can stay plugged in (idle; firmware never initializes it). Camera SCCB uses its own I2C bus on `26`/`27`. |

> **Keep the SD card slot empty.** The SD interface shares `GPIO2, 4, 12, 13, 14, 15` and would conflict with the LD2420, the BMP280, and the free pins.

> **No analog inputs available with Wi-Fi on.** All header GPIOs (`12–15`, `2`, `4`, `0`) are on ADC2, which is unusable while Wi-Fi runs. For analog sensors (e.g. an NTC divider), add an **ADS1115** I2C ADC on the same `GPIO14`/`GPIO15` bus (addr `0x48`), or repurpose `GPIO33` (ADC1) by removing the onboard LED.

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

A lightweight **Node.js 22 + Express + SQLite** Docker service in `server/` receives radar events (`POST /api/radar`) and 60-second device health + BMP280 environment heartbeats (`POST /api/heartbeat`) from the ESP32, persisting them into a named Docker volume (`ld2420_radar_data`) with a live Bootstrap 5.3 + Chart.js pattern & room-environment dashboard.

- **Data Retention Note:**
  - `radar_events` (motion/visit rows) are kept until manually cleared from the UI (`Clear Database`).
  - `device_health` (60 s MCU telemetry + BMP280 `env_temp_c` / `env_pressure_hpa` history) uses an **implicit 30-day rolling retention** (`HEALTH_RETENTION_DAYS = 30` in `server/src/db.js`, ~43k rows/month) and is untouched by `Clear Database`. Adjust `HEALTH_RETENTION_DAYS` in `server/src/db.js` (or split environment history into its own retention policy) if different retention windows are needed later.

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
