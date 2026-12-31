const express = require('express');
const { resolveWindowRange, buildEnvSeries } = require('../services/patterns');

const toInt = (v) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : 0);
const toFloat = (v, digits = 2) =>
  v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))
    ? Number(Number(v).toFixed(digits))
    : null;
const ONLINE_THRESHOLD_MS = 150000; // 2.5 minutes (allows 2 missed 60s heartbeats before marking offline)

// POST & GET /api/heartbeat (aliased to /api/device-health for backwards compatibility)
const HEARTBEAT_PATHS = ['/api/heartbeat', '/api/device-health'];

module.exports = function deviceHealthRoutes({ repo, config = {} }) {
  const router = express.Router();

  router.post(HEARTBEAT_PATHS, (req, res) => {
    const b = req.body || {};
    const receivedAt = Date.now();
    const deviceId =
      typeof b.device_id === 'string' && b.device_id.trim() ? b.device_id.trim().slice(0, 32) : 'esp32';
    const chipTempC = toFloat(b.chip_temp_c, 1);
    const envTempC = toFloat(b.env_temp_c, 2);
    const envPressureHpa = toFloat(b.env_pressure_hpa, 2);

    const entry = {
      receivedAt,
      deviceId,
      uptimeS: toInt(b.uptime_s),
      freeHeapKb: toInt(b.free_heap_kb),
      minHeapKb: toInt(b.min_heap_kb),
      freePsramKb: toInt(b.free_psram_kb),
      rssiDbm: toInt(b.rssi_dbm),
      cpu0Pct: Math.min(Math.max(toInt(b.cpu0_pct), 0), 100),
      cpu1Pct: Math.min(Math.max(toInt(b.cpu1_pct), 0), 100),
      chipTempC,
      envTempC,
      envPressureHpa,
      resetReason: typeof b.reset_reason === 'string' ? b.reset_reason.slice(0, 24) : 'UNKNOWN',
      sourceIp: (req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, ''),
    };

    const id = repo.insertDeviceHealth(entry);
    res.json({ ok: true, id });
  });

  router.get(HEARTBEAT_PATHS, (req, res) => {
    const now = Date.now();
    const tz = config.TZ || 'UTC';
    const devices = repo.listLatestDeviceHealth().map((d) => ({
      ...d,
      online: now - d.received_at <= ONLINE_THRESHOLD_MS,
      age_s: Math.max(0, Math.round((now - d.received_at) / 1000)),
    }));

    const historyLimit = Math.min(Math.max(Number(req.query.history) || 0, 0), 1000);
    const payload = {
      now,
      online_threshold_ms: ONLINE_THRESHOLD_MS,
      devices,
    };
    if (historyLimit > 0) {
      payload.history = repo.listDeviceHealthHistory(historyLimit);
    }
    if (req.query.window) {
      const range = resolveWindowRange(String(req.query.window), {
        nowMs: now,
        tz,
        firstAtMs: repo.getFirstDeviceHealthAt(),
      });
      const envRows = repo.listEnvBetween(range.startMs, range.endMs);
      payload.env_history = buildEnvSeries(envRows, {
        startMs: range.startMs,
        endMs: range.endMs,
        tz,
        window: range.window,
      });
    }

    res.json(payload);
  });

  return router;
};
