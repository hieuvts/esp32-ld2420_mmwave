#include "web_dashboard.h"
#include "ld2420_sensor.h"
#include "bmp280_sensor.h"
#include "camera_service.h"
#include <WiFi.h>
#include <WebServer.h>
#include <ArduinoJson.h>

namespace {
  WebServer server(80);
  const char* gpio13ModeLabel = "INPUT";

  const char INDEX_HTML[] PROGMEM = R"rawliteral(<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>ESP32-CAM • HLK-LD2420 Live Monitor</title>
  <style>
    :root { --bg:#121417; --card:#1c1f24; --border:#2e343d; --text:#e6edf3; --muted:#8b949e; --green:#2ea043; --blue:#4dabf7; }
    * { box-sizing:border-box; margin:0; padding:0; }
    body { font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--text); padding:20px; max-width:760px; margin:0 auto; }
    header { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom:18px; }
    h1 { font-size:1.25rem; }
    .sub { font-size:0.82rem; color:var(--muted); margin-top:2px; }
    button { background:var(--card); color:var(--text); border:1px solid var(--border); padding:8px 14px; border-radius:6px; cursor:pointer; font-size:0.88rem; }
    button:hover { border-color:var(--blue); }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(160px,1fr)); gap:12px; margin-bottom:16px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:8px; padding:14px 16px; }
    .label { font-size:0.72rem; text-transform:uppercase; color:var(--muted); letter-spacing:0.5px; font-weight:600; }
    .val { font-size:1.55rem; font-weight:700; margin-top:6px; }
    .on { color:#51cf66; }
    .off { color:var(--muted); }
    .dist { color:var(--blue); }
    .meta { font-size:0.88rem; color:var(--text); margin-top:6px; line-height:1.5; }
    .cfg-box { background:var(--card); border:1px solid var(--border); border-radius:8px; padding:14px 16px; margin-bottom:16px; }
    .cfg-row { display:flex; flex-wrap:wrap; align-items:flex-end; gap:12px; margin-top:10px; }
    .field { display:flex; flex-direction:column; gap:4px; }
    .field label { font-size:0.75rem; color:var(--muted); }
    .field input, .field select { background:#0d0f12; color:var(--text); border:1px solid var(--border); border-radius:6px; padding:7px 10px; font-size:0.88rem; }
    .btn-save { background:var(--green); border-color:var(--green); color:#fff; font-weight:600; }
    .cfg-msg { font-size:0.82rem; margin-top:8px; color:var(--muted); }
    .msg-ok { color:#51cf66; }
    .msg-err { color:#ff7b72; }
    .log-box { background:var(--card); border:1px solid var(--border); border-radius:8px; padding:14px 16px; margin-bottom:16px; }
    .cam-box { background:var(--card); border:1px solid var(--border); border-radius:8px; padding:14px 16px; margin-bottom:16px; }
    .gpio-box { background:var(--card); border:1px solid var(--border); border-radius:8px; padding:14px 16px; }
    .gpio-row { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-top:10px; }
    .cam-bar { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; }
    .cam-preview { margin-top:12px; background:#0d0f12; border:1px solid var(--border); border-radius:6px; min-height:180px; display:flex; align-items:center; justify-content:center; overflow:hidden; }
    .cam-preview img { display:none; max-width:100%; max-height:320px; width:auto; height:auto; }
    .cam-placeholder { color:var(--muted); font-size:0.84rem; padding:24px; text-align:center; }
    pre { margin-top:10px; background:#0d0f12; border:1px solid var(--border); border-radius:6px; padding:10px 12px; font-family:ui-monospace,Consolas,monospace; font-size:0.82rem; color:#c9d1d9; max-height:280px; overflow-y:auto; white-space:pre-wrap; }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>HLK-LD2420 Radar Monitor</h1>
      <div class="sub">RX: GPIO2 (OT1) • TX: Disabled (GPIO4 Flash LED OFF)</div>
    </div>
    <button id="baudBtn" type="button">Switch Baud</button>
  </header>

  <section class="grid">
    <div class="card">
      <div class="label">Presence</div>
      <div class="val off" id="presenceVal">--</div>
    </div>
    <div class="card">
      <div class="label">Distance</div>
      <div class="val dist" id="distVal">-- cm</div>
    </div>
    <div class="card">
      <div class="label">UART Baud / Mode</div>
      <div class="meta" id="uartVal">--</div>
    </div>
    <div class="card">
      <div class="label">RX Bytes / Frames</div>
      <div class="meta" id="countsVal">--</div>
    </div>
    <div class="card">
      <div class="label">Temperature</div>
      <div class="val" id="tempVal">-- &deg;C</div>
      <div class="sub" id="tempSub">exact: --</div>
    </div>
    <div class="card">
      <div class="label">Pressure</div>
      <div class="val" id="pressVal">-- hPa</div>
      <div class="sub" id="envChip">sensor: --</div>
    </div>
  </section>

  <section class="cfg-box">
    <div class="label">Configure LD2420 (Pulses GPIO4 TX for ~100ms &amp; Saves to Radar Flash)</div>
    <div class="cfg-row">
      <div class="field">
        <label for="maxGateSel">Max Distance (Gate)</label>
        <select id="maxGateSel">
          <option value="2">Gate 2 (~1.4 m)</option>
          <option value="3">Gate 3 (~2.1 m)</option>
          <option value="4">Gate 4 (~2.8 m)</option>
          <option value="5" selected>Gate 5 (~3.5 m)</option>
          <option value="6">Gate 6 (~4.2 m)</option>
          <option value="7">Gate 7 (~4.9 m)</option>
          <option value="9">Gate 9 (~6.3 m)</option>
          <option value="12">Gate 12 (~8.4 m)</option>
        </select>
      </div>
      <div class="field">
        <label for="delayInput">Clear Delay (sec)</label>
        <input id="delayInput" type="number" min="1" max="600" value="5" style="width:95px">
      </div>
      <button id="saveCfgBtn" class="btn-save" type="button">Apply to LD2420</button>
    </div>
    <div class="cfg-msg" id="cfgMsg">Tip: Gate 5 (~3.5 m) ignores walls at 5 m; 5s clears fast when room empties.</div>
  </section>

  <section class="log-box">
    <div class="label">Recent LD2420 Frames</div>
    <pre id="logPre">Waiting for data...</pre>
  </section>

  <section class="cam-box">
    <div class="cam-bar">
      <div>
        <div class="label">Camera Snapshot</div>
        <div class="sub" id="camStatus">Click Capture to grab a frame from OV2640</div>
      </div>
      <button id="captureBtn" class="btn-save" type="button">Capture</button>
    </div>
    <div class="cam-preview">
      <img id="camImg" alt="Camera snapshot">
      <div class="cam-placeholder" id="camPlaceholder">No photo captured yet</div>
    </div>
  </section>

  <section class="gpio-box">
    <div class="label">GPIO13 Diagnostic Test</div>
    <div class="sub" id="gpio13Status">Mode: INPUT • Read: --</div>
    <div class="gpio-row">
      <button type="button" onclick="setGpio13('high')">Drive HIGH (~3.3V)</button>
      <button type="button" onclick="setGpio13('low')">Drive LOW (0V)</button>
      <button type="button" onclick="setGpio13('pullup')">INPUT_PULLUP</button>
      <button type="button" onclick="setGpio13('input')">INPUT (Hi-Z)</button>
    </div>
  </section>

  <script>
    const presenceEl = document.getElementById('presenceVal');
    const distEl = document.getElementById('distVal');
    const uartEl = document.getElementById('uartVal');
    const countsEl = document.getElementById('countsVal');
    const tempEl = document.getElementById('tempVal');
    const tempSubEl = document.getElementById('tempSub');
    const pressEl = document.getElementById('pressVal');
    const envChipEl = document.getElementById('envChip');
    const logPre = document.getElementById('logPre');
    const baudBtn = document.getElementById('baudBtn');
    const saveCfgBtn = document.getElementById('saveCfgBtn');
    const maxGateSel = document.getElementById('maxGateSel');
    const delayInput = document.getElementById('delayInput');
    const cfgMsg = document.getElementById('cfgMsg');
    const captureBtn = document.getElementById('captureBtn');
    const camStatus = document.getElementById('camStatus');
    const camImg = document.getElementById('camImg');
    const camPlaceholder = document.getElementById('camPlaceholder');
    const gpio13Status = document.getElementById('gpio13Status');
    let syncedCfgOnce = false;
    let lastCamUrl = null;
    let sessionTempMin = null;
    let sessionTempMax = null;

    async function refresh() {
      try {
        const res = await fetch('/api/status', { cache: 'no-store' });
        if (!res.ok) return;
        const d = await res.json();

        presenceEl.textContent = d.presence ? 'DETECTED' : 'CLEAR';
        presenceEl.className = 'val ' + (d.presence ? 'on' : 'off');
        distEl.textContent = d.distance_cm + ' cm (' + (d.distance_cm / 100).toFixed(2) + ' m)';
        uartEl.textContent = d.baud + ' bps (' + d.mode + (d.baud_locked ? ', locked' : ', probing') + ')';
        const age = d.last_frame_age_ms >= 0 ? (d.last_frame_age_ms / 1000).toFixed(1) + 's ago' : 'none yet';
        countsEl.textContent = d.rx_bytes + ' B / ' + d.valid_frames + ' frames (' + age + ')';
        if (d.env && d.env.present && d.env.temperature_c !== null) {
          const t = Number(d.env.temperature_c);
          const p = Number(d.env.pressure_hpa);
          sessionTempMin = sessionTempMin === null ? t : Math.min(sessionTempMin, t);
          sessionTempMax = sessionTempMax === null ? t : Math.max(sessionTempMax, t);
          tempEl.textContent = t.toFixed(1) + ' \u00B0C';
          tempSubEl.textContent =
            t.toFixed(2) + ' \u00B0C (' + sessionTempMin.toFixed(2) + '\u2013' + sessionTempMax.toFixed(2) + ')';
          pressEl.textContent = p.toFixed(1) + ' hPa';
          envChipEl.textContent =
            p.toFixed(2) + ' hPa \u2022 ' + d.env.chip + ' @ 0x' + d.env.i2c_addr.toString(16);
        } else {
          tempEl.textContent = '-- \u00B0C';
          tempSubEl.textContent = 'exact: --';
          pressEl.textContent = '-- hPa';
          envChipEl.textContent = 'sensor: not found (GPIO14/15)';
        }
        baudBtn.textContent = 'Switch to ' + (d.baud === 115200 ? '256000' : '115200') + ' baud';

        if (!syncedCfgOnce && d.config) {
          maxGateSel.value = String(d.config.max_gate);
          delayInput.value = String(d.config.timeout_s);
          syncedCfgOnce = true;
        }

        if (Array.isArray(d.logs) && d.logs.length > 0) {
          logPre.textContent = d.logs.join('\n');
        }
        if (d.gpio13) {
          gpio13Status.textContent = 'Mode: ' + d.gpio13.mode + ' \u2022 digitalRead(13): ' + (d.gpio13.level ? 'HIGH (1)' : 'LOW (0)');
        }
      } catch (_) {}
    }

    async function setGpio13(mode) {
      try {
        await fetch('/api/gpio13?mode=' + encodeURIComponent(mode), { method: 'POST' });
        await refresh();
      } catch (_) {}
    }

    baudBtn.addEventListener('click', async () => {
      baudBtn.disabled = true;
      try {
        await fetch('/api/baud', { method: 'POST' });
        await refresh();
      } finally {
        baudBtn.disabled = false;
      }
    });

    saveCfgBtn.addEventListener('click', async () => {
      saveCfgBtn.disabled = true;
      cfgMsg.className = 'cfg-msg';
      cfgMsg.textContent = 'Sending config to LD2420 (watch for brief flash)...';
      try {
        const res = await fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            min_gate: 0,
            max_gate: Number(maxGateSel.value),
            timeout_s: Number(delayInput.value)
          })
        });
        const data = await res.json();
        cfgMsg.textContent = data.message || (res.ok ? 'Saved!' : 'Failed');
        cfgMsg.className = 'cfg-msg ' + (res.ok ? 'msg-ok' : 'msg-err');
        await refresh();
      } catch (e) {
        cfgMsg.textContent = 'Request error: ' + e.message;
        cfgMsg.className = 'cfg-msg msg-err';
      } finally {
        saveCfgBtn.disabled = false;
      }
    });

    captureBtn.addEventListener('click', async () => {
      captureBtn.disabled = true;
      camStatus.textContent = 'Capturing...';
      try {
        const res = await fetch('/api/capture?t=' + Date.now(), { cache: 'no-store' });
        if (!res.ok) {
          const msg = await res.text();
          throw new Error(msg || ('HTTP ' + res.status));
        }
        const blob = await res.blob();
        if (lastCamUrl) URL.revokeObjectURL(lastCamUrl);
        lastCamUrl = URL.createObjectURL(blob);
        camImg.src = lastCamUrl;
        camImg.style.display = 'block';
        camPlaceholder.style.display = 'none';
        const kb = (blob.size / 1024).toFixed(1);
        camStatus.textContent = 'Captured ' + kb + ' KB at ' + new Date().toLocaleTimeString();
      } catch (e) {
        camStatus.textContent = 'Capture error: ' + e.message;
      } finally {
        captureBtn.disabled = false;
      }
    });

    refresh();
    setInterval(refresh, 500);
  </script>
</body>
</html>)rawliteral";
}

void WebDashboard::init() {
  server.on("/", HTTP_GET, []() {
    server.send_P(200, "text/html; charset=utf-8", INDEX_HTML);
  });

  server.on("/api/status", HTTP_GET, []() {
    RadarSnapshot snap = Ld2420Sensor::getSnapshot();
    RadarConfig cfg    = Ld2420Sensor::getLastAppliedConfig();

    JsonDocument doc;
    doc["presence"]          = snap.presence;
    doc["distance_cm"]       = snap.distance_cm;
    doc["baud"]              = snap.baud;
    doc["baud_locked"]       = snap.baud_locked;
    doc["mode"]              = snap.mode;
    doc["rx_bytes"]          = snap.rx_bytes;
    doc["valid_frames"]      = snap.valid_frames;
    doc["last_frame_age_ms"] = snap.last_frame_age_ms;
    doc["uptime_s"]          = millis() / 1000;
    doc["camera_ready"]      = CameraService::isReady();

    JsonObject g13 = doc["gpio13"].to<JsonObject>();
    g13["mode"]  = gpio13ModeLabel;
    g13["level"] = digitalRead(13);

    EnvSnapshot env = Bmp280Sensor::getSnapshot();
    JsonObject envObj = doc["env"].to<JsonObject>();
    envObj["present"]  = env.present;
    envObj["chip"]     = Bmp280Sensor::chipName(env.chip_id);
    envObj["chip_id"]  = env.chip_id;
    envObj["i2c_addr"] = env.i2c_addr;
    if (env.present && !isnan(env.temperature_c)) {
      envObj["temperature_c"] = serialized(String(env.temperature_c, 2));
      envObj["pressure_hpa"]  = serialized(String(env.pressure_hpa, 2));
    } else {
      envObj["temperature_c"] = nullptr;
      envObj["pressure_hpa"]  = nullptr;
    }
    envObj["last_read_age_ms"] = env.last_read_age_ms;

    JsonObject cfgObj = doc["config"].to<JsonObject>();
    cfgObj["min_gate"]  = cfg.min_gate;
    cfgObj["max_gate"]  = cfg.max_gate;
    cfgObj["timeout_s"] = cfg.timeout_s;

    JsonArray logs = doc["logs"].to<JsonArray>();
    size_t n = Ld2420Sensor::getLogCount();
    for (size_t i = 0; i < n; i++) {
      logs.add(Ld2420Sensor::getLogAt(i));
    }

    String json;
    serializeJson(doc, json);
    server.sendHeader("Cache-Control", "no-store");
    server.send(200, "application/json", json);
  });

  server.on("/api/baud", HTTP_POST, []() {
    Ld2420Sensor::toggleBaud();
    RadarSnapshot snap = Ld2420Sensor::getSnapshot();
    JsonDocument doc;
    doc["baud"] = snap.baud;
    String json;
    serializeJson(doc, json);
    server.send(200, "application/json", json);
  });

  server.on("/api/config", HTTP_POST, []() {
    JsonDocument req;
    if (deserializeJson(req, server.arg("plain")) != DeserializationError::Ok) {
      server.send(400, "application/json", "{\"ok\":false,\"message\":\"Invalid JSON\"}");
      return;
    }
    uint8_t minGate   = req["min_gate"] | 0;
    uint8_t maxGate   = req["max_gate"] | 5;
    uint16_t timeoutS = req["timeout_s"] | 5;

    String msg;
    bool ok = Ld2420Sensor::applyConfig(minGate, maxGate, timeoutS, msg);

    JsonDocument resp;
    resp["ok"]      = ok;
    resp["message"] = msg;
    String json;
    serializeJson(resp, json);
    server.send(ok ? 200 : 502, "application/json", json);
  });

  server.on("/api/capture", HTTP_GET, []() {
    if (!CameraService::isReady()) {
      server.send(503, "text/plain", "Camera not initialized");
      return;
    }

    camera_fb_t* fb = CameraService::capture();
    if (!fb) {
      server.send(500, "text/plain", "Camera capture failed");
      return;
    }

    server.sendHeader("Cache-Control", "no-store");
    server.setContentLength(fb->len);
    server.send(200, "image/jpeg", "");

    WiFiClient client = server.client();
    size_t sent = 0;
    while (sent < fb->len && client.connected()) {
      size_t n = client.write(fb->buf + sent, fb->len - sent);
      if (n == 0) break;
      sent += n;
    }

    CameraService::release(fb);
  });

  server.on("/api/gpio13", HTTP_POST, []() {
    String mode = server.arg("mode");
    if (mode == "high") {
      pinMode(13, OUTPUT);
      digitalWrite(13, HIGH);
      gpio13ModeLabel = "OUTPUT HIGH";
    } else if (mode == "low") {
      pinMode(13, OUTPUT);
      digitalWrite(13, LOW);
      gpio13ModeLabel = "OUTPUT LOW";
    } else if (mode == "pullup") {
      pinMode(13, INPUT_PULLUP);
      gpio13ModeLabel = "INPUT_PULLUP";
    } else {
      pinMode(13, INPUT);
      gpio13ModeLabel = "INPUT";
    }

    JsonDocument resp;
    resp["mode"]  = gpio13ModeLabel;
    resp["level"] = digitalRead(13);
    String json;
    serializeJson(resp, json);
    server.send(200, "application/json", json);
  });

  server.begin();
  Serial.printf("[Web] Live LD2420 dashboard ready at http://%s/\n",
                WiFi.localIP().toString().c_str());
}

void WebDashboard::update() {
  server.handleClient();
}
