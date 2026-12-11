const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');

const PORT = Number(process.env.PORT || 8080);
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'radar.db');

// Ensure SQLite folder exists (mapped to ./data volume in Docker)
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS radar_events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    received_at INTEGER NOT NULL, -- Server Unix time in ms
    esp_ts      INTEGER NOT NULL, -- ESP32 NTP timestamp in seconds (0 if unsynced)
    presence    INTEGER NOT NULL, -- 1 = detected, 0 = clear
    distance_cm INTEGER NOT NULL, -- Distance in cm (0 when clear)
    mode        TEXT    NOT NULL, -- "ASCII" or "BINARY"
    source_ip   TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_radar_events_received_at
    ON radar_events(received_at);
`);

const insertEvent = db.prepare(`
  INSERT INTO radar_events (received_at, esp_ts, presence, distance_cm, mode, source_ip)
  VALUES (?, ?, ?, ?, ?, ?)
`);

const countEvents = db.prepare(`
  SELECT
    COUNT(*) AS total,
    MIN(received_at) AS first_at,
    MAX(received_at) AS last_at
  FROM radar_events
`);

// Group presence samples by local hour (00..23) using container TZ
const hourlySummary = db.prepare(`
  SELECT
    strftime('%H', received_at / 1000, 'unixepoch', 'localtime') AS hour,
    COUNT(*) AS total_samples,
    SUM(CASE WHEN presence = 1 THEN 1 ELSE 0 END) AS presence_samples,
    MIN(CASE WHEN presence = 1 AND distance_cm > 0 THEN distance_cm END) AS closest_cm
  FROM radar_events
  GROUP BY hour
  ORDER BY hour ASC
`);

const recentEvents = db.prepare(`
  SELECT id, received_at, esp_ts, presence, distance_cm, mode, source_ip
  FROM radar_events
  ORDER BY id DESC
  LIMIT ?
`);

const deleteAllEvents = db.prepare(`DELETE FROM radar_events`);
const resetEventSeq = db.prepare(`DELETE FROM sqlite_sequence WHERE name = 'radar_events'`);

const app = express();
// Trust local/LAN reverse proxies (like Traefik) so req.ip reads X-Forwarded-For (the real ESP32 IP)
app.set('trust proxy', 'loopback, linklocal, uniquelocal');
app.use(express.json({ limit: '16kb' }));

// Lightweight healthcheck endpoint for Docker / Arcane container health status
app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});

// 1) Ingestion endpoint called by ESP32 (REPORT_TO_URL = "http://<proxmox-ip>:8080/api/radar")
app.post('/api/radar', (req, res) => {
  const body = req.body || {};
  if (typeof body.presence === 'undefined') {
    return res.status(400).json({ ok: false, error: 'Missing presence field' });
  }

  const now = Date.now();
  const espTs = Number.isFinite(Number(body.timestamp)) ? Math.trunc(Number(body.timestamp)) : 0;
  const presence = body.presence ? 1 : 0;
  const distanceCm = Number.isFinite(Number(body.distance_cm)) ? Math.trunc(Number(body.distance_cm)) : 0;
  const mode = typeof body.mode === 'string' ? body.mode.slice(0, 16) : 'unknown';
  const rawIp = req.ip || req.socket?.remoteAddress || '';
  const sourceIp = rawIp.replace(/^::ffff:/, '');

  const result = insertEvent.run(now, espTs, presence, distanceCm, mode, sourceIp);

  console.log(
    `[${new Date(now).toISOString()}] #${result.lastInsertRowid} presence=${presence ? 'ON ' : 'OFF'} dist=${distanceCm}cm mode=${mode} ip=${sourceIp}`
  );

  res.json({ ok: true, id: Number(result.lastInsertRowid) });
});

// 2) JSON dump for inspecting overnight collection & building reports tomorrow
app.get('/api/events', (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 5000);
  res.json({
    tz: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone,
    summary: countEvents.get(),
    hourly: hourlySummary.all(),
    recent: recentEvents.all(limit),
  });
});

// 3) Clear all stored events (requires explicit { confirm: "CLEAR" } body)
app.delete('/api/events', (req, res) => {
  if (req.body?.confirm !== 'CLEAR') {
    return res.status(400).json({ ok: false, error: 'Confirmation required' });
  }
  const result = deleteAllEvents.run();
  resetEventSeq.run();
  const deleted = Number(result.changes || 0);
  console.log(`[${new Date().toISOString()}] Cleared ${deleted} radar_events rows (ip=${req.ip || ''})`);
  res.json({ ok: true, deleted });
});

// 4) Minimal browser page so you can verify overnight collection at http://<proxmox-ip>:8080/
app.get('/', (_req, res) => {
  const summary = countEvents.get();
  const hourly = hourlySummary.all();
  const recent = recentEvents.all(30);
  const tz = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const fmt = (ms) => (ms ? new Date(ms).toLocaleString('sv-SE', { timeZone: tz }) : '—');

  const hourlyRows = hourly.length
    ? hourly
        .map(
          (h) => `<tr>
            <td>${h.hour}:00</td>
            <td>${h.presence_samples}</td>
            <td>${h.closest_cm !== null ? h.closest_cm + ' cm' : '—'}</td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="3">No events yet</td></tr>';

  const recentRows = recent.length
    ? recent
        .map(
          (r) => `<tr>
            <td>${r.id}</td>
            <td>${fmt(r.received_at)}</td>
            <td style="color:${r.presence ? '#4ade80' : '#94a3b8'}">${r.presence ? 'ON' : 'OFF'}</td>
            <td>${r.distance_cm} cm</td>
            <td>${r.mode}</td>
            <td style="color:#94a3b8">${r.source_ip || '—'}</td>
          </tr>`
        )
        .join('')
    : '<tr><td colspan="6">Waiting for ESP32 POSTs to /api/radar...</td></tr>';

  res.type('html').send(`<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>LD2420 Radar Collector</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #e2e8f0; max-width: 820px; margin: 24px auto; padding: 0 16px; }
    .topbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
    h1 { font-size: 1.25rem; margin: 0 0 4px; }
    .meta { color: #94a3b8; font-size: 0.9rem; margin-bottom: 20px; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 24px; font-size: 0.9rem; background: #1e293b; border-radius: 8px; overflow: hidden; }
    th, td { text-align: left; padding: 8px 12px; border-bottom: 1px solid #334155; }
    th { background: #0b1120; color: #94a3b8; font-weight: 600; }
    code { background: #1e293b; padding: 2px 6px; border-radius: 4px; }
    .btn { cursor: pointer; border-radius: 6px; padding: 7px 13px; font-size: 0.85rem; font-weight: 600; border: 1px solid transparent; }
    .btn-danger { background: #7f1d1d; color: #fecaca; border-color: #dc2626; }
    .btn-danger:hover:not(:disabled) { background: #991b1b; }
    .btn-danger:disabled { opacity: 0.45; cursor: not-allowed; }
    .btn-cancel { background: #334155; color: #e2e8f0; }
    .btn-cancel:hover { background: #475569; }
    dialog { background: #1e293b; color: #e2e8f0; border: 1px solid #ef4444; border-radius: 10px; max-width: 420px; padding: 20px; box-shadow: 0 20px 40px rgba(0,0,0,0.6); }
    dialog::backdrop { background: rgba(2, 6, 23, 0.75); }
    .warn-title { color: #f87171; font-weight: 700; font-size: 1.05rem; margin: 0 0 10px; }
    .warn-body { color: #cbd5e1; font-size: 0.9rem; line-height: 1.45; margin-bottom: 18px; }
    .dialog-actions { display: flex; justify-content: flex-end; gap: 10px; }
  </style>
</head>
<body>
  <div class="topbar">
    <h1>LD2420 Radar Overnight Collector</h1>
    <button id="clearBtn" class="btn btn-danger" ${summary.total === 0 ? 'disabled' : ''}>Clear Database</button>
  </div>
  <div class="meta">
    Total rows: <b>${summary.total}</b> &bull;
    First: <b>${fmt(summary.first_at)}</b> &bull;
    Last: <b>${fmt(summary.last_at)}</b> &bull;
    TZ: <code>${tz}</code> &bull;
    <a href="/api/events?limit=500" style="color:#38bdf8">Raw JSON</a>
  </div>

  <dialog id="confirmDialog">
    <div class="warn-title">&#9888; Clear Entire Radar Database?</div>
    <div class="warn-body">
      This will <b>permanently delete all ${summary.total} recorded event(s)</b> from SQLite and reset the event counter back to <code>#1</code>.<br><br>
      This action cannot be undone.
    </div>
    <div class="dialog-actions">
      <button id="cancelClearBtn" class="btn btn-cancel" type="button">Cancel</button>
      <button id="confirmClearBtn" class="btn btn-danger" type="button">Yes, Delete All Data</button>
    </div>
  </dialog>

  <h3>Hourly Snapshot</h3>
  <table>
    <thead><tr><th>Hour</th><th>Presence Samples</th><th>Closest Distance</th></tr></thead>
    <tbody>${hourlyRows}</tbody>
  </table>

  <h3>Latest 30 Events</h3>
  <table>
    <thead><tr><th>#</th><th>Time</th><th>State</th><th>Distance</th><th>Mode</th><th>Source IP</th></tr></thead>
    <tbody>${recentRows}</tbody>
  </table>

  <script>
    const dlg = document.getElementById('confirmDialog');
    const clearBtn = document.getElementById('clearBtn');
    const cancelBtn = document.getElementById('cancelClearBtn');
    const confirmBtn = document.getElementById('confirmClearBtn');

    clearBtn?.addEventListener('click', () => dlg.showModal());
    cancelBtn?.addEventListener('click', () => dlg.close());

    confirmBtn?.addEventListener('click', async () => {
      confirmBtn.disabled = true;
      confirmBtn.textContent = 'Deleting...';
      try {
        const res = await fetch('/api/events', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ confirm: 'CLEAR' }),
        });
        if (!res.ok) throw new Error('Delete failed: ' + res.status);
        window.location.reload();
      } catch (err) {
        alert(err.message);
        confirmBtn.disabled = false;
        confirmBtn.textContent = 'Yes, Delete All Data';
      }
    });
  </script>
</body>
</html>`);
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`[Collector] Listening on http://0.0.0.0:${PORT} (DB: ${DB_PATH})`);
});

function shutdown() {
  console.log('\n[Collector] Shutting down...');
  server.close(() => {
    db.close();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
