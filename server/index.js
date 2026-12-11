const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');

const PORT = Number(process.env.PORT || 8080);
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'radar.db');

// Ensure SQLite folder exists (mapped to /app/data volume in Docker)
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

const eventsSince = db.prepare(`
  SELECT id, received_at, presence, distance_cm
  FROM radar_events
  WHERE received_at >= ?
  ORDER BY received_at ASC, id ASC
`);

const deleteAllEvents = db.prepare(`DELETE FROM radar_events`);
const resetEventSeq = db.prepare(`DELETE FROM sqlite_sequence WHERE name = 'radar_events'`);

// Cache Intl formatter so 24-hour bucketing always respects TZ ("00".."23") even without OS tzdata
const hourFormatters = new Map();
function getHourInTz(ms, tz) {
  let fmt = hourFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' });
    hourFormatters.set(tz, fmt);
  }
  return fmt.format(new Date(ms));
}

// Collapse repeated distances (like LD2420's 5s clear-hold tail) into a readable movement path
function summarizePath(dists) {
  const dedup = [];
  for (const d of dists) {
    if (dedup.length === 0 || dedup[dedup.length - 1] !== d) {
      dedup.push(d);
    }
  }
  if (dedup.length <= 6) {
    return dedup;
  }
  // Keep entry, closest approach, and exit waypoints when a visit is very long
  const minVal = Math.min(...dedup);
  const minIdx = dedup.indexOf(minVal);
  const indices = new Set([0, 1, minIdx, dedup.length - 2, dedup.length - 1]);
  return [...indices].sort((a, b) => a - b).map((i) => dedup[i]);
}

/**
 * Stitch raw ON / distance / OFF rows into discrete human "Visits" and compute 24-hour patterns.
 * - Gap > 45s between ON rows without an OFF row auto-closes the previous visit (handles ESP32 reboots).
 * - Classification:
 *    * "linger"   : duration_s >= lingerSec
 *    * "close"    : duration_s < lingerSec && min_cm <= closeCm
 *    * "passerby" : duration_s < lingerSec && min_cm > closeCm (walked past farther out)
 */
function analyzePatterns(rows, { tz, closeCm, lingerSec }) {
  const MAX_GAP_MS = 45000;
  const visits = [];
  let cur = null;

  const finalizeVisit = (v, endMs, ongoing) => {
    const durationS = Math.max(0, Number(((endMs - v.startMs) / 1000).toFixed(1)));
    const minCm = v.dists.length ? Math.min(...v.dists) : 0;
    const maxCm = v.dists.length ? Math.max(...v.dists) : 0;

    let kind = 'passerby';
    if (durationS >= lingerSec) {
      kind = 'linger';
    } else if (minCm > 0 && minCm <= closeCm) {
      kind = 'close';
    }

    visits.push({
      visit_no: visits.length + 1,
      start_at: v.startMs,
      end_at: endMs,
      hour: getHourInTz(v.startMs, tz),
      duration_s: durationS,
      min_cm: minCm,
      max_cm: maxCm,
      samples: v.samples,
      kind,
      ongoing,
      path: summarizePath(v.dists),
    });
  };

  for (const r of rows) {
    if (r.presence === 1) {
      if (cur && r.received_at - cur.lastMs > MAX_GAP_MS) {
        finalizeVisit(cur, cur.lastMs, false);
        cur = null;
      }
      if (!cur) {
        cur = { startMs: r.received_at, lastMs: r.received_at, samples: 0, dists: [] };
      }
      cur.lastMs = r.received_at;
      cur.samples++;
      if (r.distance_cm > 0) {
        cur.dists.push(r.distance_cm);
      }
    } else if (cur) {
      finalizeVisit(cur, r.received_at, false);
      cur = null;
    }
  }

  // Handle a visit still active right now
  if (cur) {
    const ongoing = Date.now() - cur.lastMs < MAX_GAP_MS;
    const endMs = ongoing ? Math.max(cur.lastMs, Date.now()) : cur.lastMs;
    finalizeVisit(cur, endMs, ongoing);
  }

  // Build 24 hourly buckets ("00" .. "23")
  const hours = Array.from({ length: 24 }, (_, h) => ({
    hour: String(h).padStart(2, '0'),
    visits: 0,
    linger: 0,
    close: 0,
    passerby: 0,
    occupied_s: 0,
    closest_cm: null,
  }));

  let lingerCount = 0;
  let closeCount = 0;
  let passerbyCount = 0;
  let closestVisit = null;
  let longestVisit = null;

  for (const v of visits) {
    const bucket = hours[Number(v.hour)];
    bucket.visits++;
    bucket[v.kind]++;
    bucket.occupied_s = Number((bucket.occupied_s + v.duration_s).toFixed(1));
    if (v.min_cm > 0 && (bucket.closest_cm === null || v.min_cm < bucket.closest_cm)) {
      bucket.closest_cm = v.min_cm;
    }

    if (v.kind === 'linger') lingerCount++;
    else if (v.kind === 'close') closeCount++;
    else passerbyCount++;

    if (v.min_cm > 0 && (!closestVisit || v.min_cm < closestVisit.min_cm)) {
      closestVisit = v;
    }
    if (!longestVisit || v.duration_s > longestVisit.duration_s) {
      longestVisit = v;
    }
  }

  const activeHours = hours.filter((h) => h.visits > 0);
  const busiestHour = activeHours.length
    ? [...activeHours].sort((a, b) => b.visits - a.visits || b.occupied_s - a.occupied_s)[0]
    : null;

  const passerbyHours = hours.filter((h) => h.passerby > 0);
  const passerbyPeak = passerbyHours.length
    ? [...passerbyHours].sort((a, b) => b.passerby - a.passerby)[0]
    : null;

  return {
    insights: {
      total_visits: visits.length,
      linger_count: lingerCount,
      close_count: closeCount,
      passerby_count: passerbyCount,
      busiest_hour: busiestHour,
      passerby_hour: passerbyPeak,
      closest_visit: closestVisit,
      longest_visit: longestVisit,
    },
    hours,
    visits: visits.slice(-100).reverse(), // Newest first
  };
}

const app = express();
// Trust local/LAN reverse proxies (like Traefik) so req.ip reads X-Forwarded-For (the real ESP32 IP)
app.set('trust proxy', 'loopback, linklocal, uniquelocal');
app.use(express.json({ limit: '16kb' }));

// Lightweight healthcheck endpoint for Docker / Arcane container health status
app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});

// 1) Ingestion endpoint called by ESP32 (REPORT_TO_URL = "http://<proxmox-ip>:<port>/api/radar")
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

// 2) Raw JSON dump
app.get('/api/events', (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 5000);
  res.json({
    tz: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone,
    summary: countEvents.get(),
    hourly: hourlySummary.all(),
    recent: recentEvents.all(limit),
  });
});

// 3) Pattern report JSON (stitched visits + 24h profile + highlights)
app.get('/api/patterns', (req, res) => {
  const tz = process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const win = String(req.query.window || '7d');
  const closeCm = Math.min(Math.max(Number(req.query.closeCm) || 110, 20), 600);
  const lingerSec = Math.min(Math.max(Number(req.query.lingerSec) || 15, 3), 600);

  const windowMsMap = {
    '24h': 24 * 3600 * 1000,
    '7d': 7 * 24 * 3600 * 1000,
    '30d': 30 * 24 * 3600 * 1000,
  };
  const sinceMs = windowMsMap[win] ? Date.now() - windowMsMap[win] : 0;

  const rows = eventsSince.all(sinceMs);
  const report = analyzePatterns(rows, { tz, closeCm, lingerSec });

  res.json({
    tz,
    params: { window: windowMsMap[win] ? win : 'all', closeCm, lingerSec },
    summary: countEvents.get(),
    ...report,
    recent_raw: recentEvents.all(30),
  });
});

// 4) Clear all stored events (requires explicit { confirm: "CLEAR" } body)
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

// 5) Pattern Report Web Dashboard
app.get('/', (_req, res) => {
  res.type('html').send(`<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>LD2420 Door Guard — Pattern Report</title>
  <style>
    :root { --bg:#0f172a; --card:#1e293b; --border:#334155; --muted:#94a3b8; --linger:#f59e0b; --close:#38bdf8; --pass:#a78bfa; }
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: #e2e8f0; max-width: 1020px; margin: 22px auto; padding: 0 16px 40px; }
    .topbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 6px; }
    h1 { font-size: 1.3rem; margin: 0; }
    h3 { font-size: 1rem; margin: 22px 0 10px; color: #f1f5f9; }
    .meta { color: var(--muted); font-size: 0.86rem; margin-bottom: 16px; }
    code { background: var(--card); padding: 2px 6px; border-radius: 4px; }
    a { color: #38bdf8; text-decoration: none; }
    a:hover { text-decoration: underline; }

    .controls { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; background: var(--card); border: 1px solid var(--border); padding: 10px 14px; border-radius: 8px; margin-bottom: 16px; font-size: 0.85rem; }
    .controls label { display: inline-flex; align-items: center; gap: 6px; color: #cbd5e1; }
    .controls select, .controls input[type="number"] { background: #0b1120; color: #f8fafc; border: 1px solid var(--border); border-radius: 5px; padding: 4px 8px; font-size: 0.85rem; width: 74px; }
    .controls select { width: auto; }

    .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; margin-bottom: 20px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; }
    .card-label { color: var(--muted); font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; }
    .card-val { font-size: 1.25rem; font-weight: 700; margin: 4px 0 2px; }
    .card-sub { color: var(--muted); font-size: 0.8rem; }

    .chart-box { background: var(--card); border: 1px solid var(--border); border-radius: 8px; padding: 16px 14px 12px; }
    .legend { display: flex; gap: 16px; font-size: 0.8rem; color: #cbd5e1; margin-bottom: 12px; flex-wrap: wrap; }
    .dot { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 5px; vertical-align: middle; }
    .bars { display: grid; grid-template-columns: repeat(24, 1fr); gap: 4px; align-items: end; height: 150px; padding-top: 14px; border-bottom: 1px solid var(--border); }
    .bar-col { display: flex; flex-direction: column; align-items: center; height: 100%; justify-content: flex-end; position: relative; }
    .bar-stack { width: 100%; max-width: 24px; display: flex; flex-direction: column-reverse; border-radius: 3px 3px 0 0; overflow: hidden; min-height: 1px; }
    .seg-linger { background: var(--linger); }
    .seg-close { background: var(--close); }
    .seg-pass { background: var(--pass); }
    .bar-count { font-size: 0.7rem; color: #cbd5e1; margin-bottom: 3px; }
    .bar-labels { display: grid; grid-template-columns: repeat(24, 1fr); gap: 4px; text-align: center; padding-top: 6px; font-size: 0.72rem; color: var(--muted); }
    .bar-min { font-size: 0.65rem; color: #64748b; margin-top: 2px; }

    table { width: 100%; border-collapse: collapse; font-size: 0.86rem; background: var(--card); border-radius: 8px; overflow: hidden; }
    th, td { text-align: left; padding: 8px 11px; border-bottom: 1px solid var(--border); }
    th { background: #0b1120; color: var(--muted); font-weight: 600; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.75rem; font-weight: 600; }
    .b-linger { background: rgba(245,158,11,0.18); color: #fbbf24; border: 1px solid rgba(245,158,11,0.4); }
    .b-close  { background: rgba(56,189,248,0.16); color: #7dd3fc; border: 1px solid rgba(56,189,248,0.4); }
    .b-pass   { background: rgba(167,139,250,0.16); color: #c4b5fd; border: 1px solid rgba(167,139,250,0.35); }
    .path { color: var(--muted); font-family: ui-monospace, monospace; font-size: 0.8rem; }

    details { margin-top: 22px; }
    summary { cursor: pointer; color: var(--muted); font-size: 0.9rem; font-weight: 600; margin-bottom: 10px; }

    .btn { cursor: pointer; border-radius: 6px; padding: 7px 13px; font-size: 0.83rem; font-weight: 600; border: 1px solid transparent; }
    .btn-danger { background: #7f1d1d; color: #fecaca; border-color: #dc2626; }
    .btn-danger:hover:not(:disabled) { background: #991b1b; }
    .btn-danger:disabled { opacity: 0.45; cursor: not-allowed; }
    .btn-cancel { background: #334155; color: #e2e8f0; }
    .btn-cancel:hover { background: #475569; }
    dialog { background: var(--card); color: #e2e8f0; border: 1px solid #ef4444; border-radius: 10px; max-width: 420px; padding: 20px; box-shadow: 0 20px 40px rgba(0,0,0,0.6); }
    dialog::backdrop { background: rgba(2, 6, 23, 0.75); }
    .warn-title { color: #f87171; font-weight: 700; font-size: 1.05rem; margin: 0 0 10px; }
    .warn-body { color: #cbd5e1; font-size: 0.9rem; line-height: 1.45; margin-bottom: 18px; }
    .dialog-actions { display: flex; justify-content: flex-end; gap: 10px; }
  </style>
</head>
<body>
  <div class="topbar">
    <h1>LD2420 Door Guard &mdash; Pattern Report</h1>
    <button id="clearBtn" class="btn btn-danger" disabled>Clear Database</button>
  </div>
  <div class="meta" id="metaLine">Loading radar history...</div>

  <div class="controls">
    <label>Window:
      <select id="winSel">
        <option value="24h">Last 24h</option>
        <option value="7d" selected>Last 7 days</option>
        <option value="30d">Last 30 days</option>
        <option value="all">All time</option>
      </select>
    </label>
    <label title="Visits coming this close (or closer) count as Close Pass instead of a far Passer-by">
      Close door &le; <input id="closeInput" type="number" min="20" max="500" step="5" value="110"> cm
    </label>
    <label title="Visits lasting at least this many seconds (including LD2420's ~5s hold delay) count as Lingered">
      Linger &ge; <input id="lingerInput" type="number" min="4" max="300" step="1" value="15"> s
    </label>
    <label style="margin-left:auto">
      <input id="liveChk" type="checkbox" checked> Live refresh (5s)
    </label>
  </div>

  <div class="cards" id="cardsGrid"></div>

  <h3>24-Hour Activity Pattern</h3>
  <div class="chart-box">
    <div class="legend">
      <span><i class="dot" style="background:var(--linger)"></i><b>Lingered</b> (stayed &ge; threshold)</span>
      <span><i class="dot" style="background:var(--close)"></i><b>Close Pass</b> (brief, stepped close to door)</span>
      <span><i class="dot" style="background:var(--pass)"></i><b>Passer-by</b> (brief walk-by farther out)</span>
    </div>
    <div class="bars" id="barsGrid"></div>
    <div class="bar-labels" id="barLabels"></div>
  </div>

  <h3>Recent Visits (Stitched Sessions)</h3>
  <table>
    <thead>
      <tr><th>Visit</th><th>Start Time</th><th>Pattern</th><th>Duration</th><th>Closest</th><th>Distance Path (cm)</th></tr>
    </thead>
    <tbody id="visitsBody"></tbody>
  </table>

  <details>
    <summary>Latest 30 Raw Sensor Rows (SQLite)</summary>
    <table>
      <thead><tr><th>#</th><th>Time</th><th>State</th><th>Distance</th><th>Mode</th><th>Source IP</th></tr></thead>
      <tbody id="rawBody"></tbody>
    </table>
  </details>

  <dialog id="confirmDialog">
    <div class="warn-title">&#9888; Clear Entire Radar Database?</div>
    <div class="warn-body">
      This will <b>permanently delete all <span id="delCount">0</span> recorded event(s)</b> from SQLite and reset the event counter back to <code>#1</code>.<br><br>
      This action cannot be undone.
    </div>
    <div class="dialog-actions">
      <button id="cancelClearBtn" class="btn btn-cancel" type="button">Cancel</button>
      <button id="confirmClearBtn" class="btn btn-danger" type="button">Yes, Delete All Data</button>
    </div>
  </dialog>

  <script>
    const winSel = document.getElementById('winSel');
    const closeInput = document.getElementById('closeInput');
    const lingerInput = document.getElementById('lingerInput');
    const liveChk = document.getElementById('liveChk');
    const dlg = document.getElementById('confirmDialog');
    const clearBtn = document.getElementById('clearBtn');

    // Restore saved thresholds from browser localStorage
    if (localStorage.getItem('rg_win')) winSel.value = localStorage.getItem('rg_win');
    if (localStorage.getItem('rg_close')) closeInput.value = localStorage.getItem('rg_close');
    if (localStorage.getItem('rg_linger')) lingerInput.value = localStorage.getItem('rg_linger');

    function fmtDate(ms, tz) {
      return ms ? new Date(ms).toLocaleString('sv-SE', { timeZone: tz }) : '—';
    }
    function fmtTime(ms, tz) {
      return ms ? new Date(ms).toLocaleTimeString('sv-SE', { timeZone: tz }) : '—';
    }
    function fmtDur(sec) {
      if (!sec) return '0s';
      if (sec < 60) return sec.toFixed(1) + 's';
      const m = Math.floor(sec / 60);
      const s = Math.round(sec % 60);
      return m + 'm ' + s + 's';
    }

    function badgeHtml(kind, ongoing) {
      const live = ongoing ? ' • LIVE' : '';
      if (kind === 'linger') return '<span class="badge b-linger">Lingered' + live + '</span>';
      if (kind === 'close')  return '<span class="badge b-close">Close Pass' + live + '</span>';
      return '<span class="badge b-pass">Passer-by' + live + '</span>';
    }

    async function loadPatterns() {
      if (dlg.open) return; // pause updates while confirmation modal is open
      const win = winSel.value;
      const closeCm = Number(closeInput.value) || 110;
      const lingerSec = Number(lingerInput.value) || 15;
      localStorage.setItem('rg_win', win);
      localStorage.setItem('rg_close', String(closeCm));
      localStorage.setItem('rg_linger', String(lingerSec));

      const res = await fetch('/api/patterns?window=' + encodeURIComponent(win) + '&closeCm=' + closeCm + '&lingerSec=' + lingerSec);
      const d = await res.json();
      const tz = d.tz;

      const totalRows = d.summary?.total || 0;
      clearBtn.disabled = totalRows === 0;
      document.getElementById('delCount').textContent = totalRows;

      document.getElementById('metaLine').innerHTML =
        'Raw rows: <b>' + totalRows + '</b> &bull; First: <b>' + fmtDate(d.summary?.first_at, tz) +
        '</b> &bull; Last: <b>' + fmtDate(d.summary?.last_at, tz) +
        '</b> &bull; TZ: <code>' + tz + '</code> &bull; ' +
        '<a href="/api/patterns?window=' + win + '&closeCm=' + closeCm + '&lingerSec=' + lingerSec + '">Patterns JSON</a> &bull; ' +
        '<a href="/api/events?limit=500">Raw JSON</a>';

      const ins = d.insights;
      const bh = ins.busiest_hour;
      const ph = ins.passerby_hour;
      const cv = ins.closest_visit;
      const lv = ins.longest_visit;

      document.getElementById('cardsGrid').innerHTML = [
        {
          label: 'Total Visits',
          val: ins.total_visits,
          sub: ins.linger_count + ' lingered • ' + ins.close_count + ' close • ' + ins.passerby_count + ' passer-by',
        },
        {
          label: 'Busiest Hour',
          val: bh ? bh.hour + ':00 – ' + bh.hour + ':59' : '—',
          sub: bh ? bh.visits + ' visits (' + fmtDur(bh.occupied_s) + ' active)' : 'No visits yet',
        },
        {
          label: 'Passer-by Peak',
          val: ph ? ph.hour + ':00 – ' + ph.hour + ':59' : '—',
          sub: ph ? ph.passerby + ' walk-bys (> ' + closeCm + ' cm)' : 'No walk-bys yet',
        },
        {
          label: 'Closest Approach',
          val: cv ? cv.min_cm + ' cm' : '—',
          sub: cv ? 'at ' + fmtTime(cv.start_at, tz) + (lv ? ' • longest ' + fmtDur(lv.duration_s) : '') : 'No distance data',
        },
      ].map((c) => '<div class="card"><div class="card-label">' + c.label + '</div><div class="card-val">' + c.val + '</div><div class="card-sub">' + c.sub + '</div></div>').join('');

      // Render 24-hour stacked bar chart
      const maxVisits = Math.max(1, ...d.hours.map((h) => h.visits));
      const maxBarPx = 115;
      document.getElementById('barsGrid').innerHTML = d.hours.map((h) => {
        if (h.visits === 0) {
          return '<div class="bar-col"><div class="bar-stack" style="height:2px;background:#334155"></div></div>';
        }
        const totalPx = Math.max(8, Math.round((h.visits / maxVisits) * maxBarPx));
        const pL = (h.linger / h.visits) * totalPx;
        const pC = (h.close / h.visits) * totalPx;
        const pP = (h.passerby / h.visits) * totalPx;
        const tip = h.hour + ':00 — ' + h.visits + ' visits (' + h.linger + ' lingered, ' + h.close + ' close, ' + h.passerby + ' passer-by), occupied ' + fmtDur(h.occupied_s) + (h.closest_cm ? ', closest ' + h.closest_cm + ' cm' : '');
        return '<div class="bar-col" title="' + tip + '">' +
          '<div class="bar-count">' + h.visits + '</div>' +
          '<div class="bar-stack" style="height:' + totalPx + 'px">' +
            (h.passerby ? '<div class="seg-pass" style="height:' + pP + 'px"></div>' : '') +
            (h.close ? '<div class="seg-close" style="height:' + pC + 'px"></div>' : '') +
            (h.linger ? '<div class="seg-linger" style="height:' + pL + 'px"></div>' : '') +
          '</div></div>';
      }).join('');

      document.getElementById('barLabels').innerHTML = d.hours.map((h) =>
        '<div><div>' + h.hour + '</div><div class="bar-min">' + (h.closest_cm ? h.closest_cm + 'cm' : '') + '</div></div>'
      ).join('');

      // Render recent stitched visits
      document.getElementById('visitsBody').innerHTML = d.visits.length
        ? d.visits.map((v) =>
            '<tr>' +
              '<td>#' + v.visit_no + '</td>' +
              '<td>' + fmtDate(v.start_at, tz) + '</td>' +
              '<td>' + badgeHtml(v.kind, v.ongoing) + '</td>' +
              '<td>' + fmtDur(v.duration_s) + '</td>' +
              '<td><b>' + (v.min_cm ? v.min_cm + ' cm' : '—') + '</b></td>' +
              '<td class="path">' + (v.path.length ? v.path.join(' &rarr; ') : '—') + '</td>' +
            '</tr>'
          ).join('')
        : '<tr><td colspan="6">No visits recorded in this time window.</td></tr>';

      // Render latest 30 raw rows
      document.getElementById('rawBody').innerHTML = d.recent_raw.length
        ? d.recent_raw.map((r) =>
            '<tr>' +
              '<td>' + r.id + '</td>' +
              '<td>' + fmtDate(r.received_at, tz) + '</td>' +
              '<td style="color:' + (r.presence ? '#4ade80' : '#94a3b8') + '">' + (r.presence ? 'ON' : 'OFF') + '</td>' +
              '<td>' + r.distance_cm + ' cm</td>' +
              '<td>' + r.mode + '</td>' +
              '<td style="color:#94a3b8">' + (r.source_ip || '—') + '</td>' +
            '</tr>'
          ).join('')
        : '<tr><td colspan="6">Waiting for ESP32 POSTs to /api/radar...</td></tr>';
    }

    [winSel, closeInput, lingerInput].forEach((el) => el.addEventListener('change', loadPatterns));
    loadPatterns();
    setInterval(() => { if (liveChk.checked) loadPatterns(); }, 5000);

    // Clear Database confirmation modal
    clearBtn.addEventListener('click', () => dlg.showModal());
    document.getElementById('cancelClearBtn').addEventListener('click', () => dlg.close());
    document.getElementById('confirmClearBtn').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = 'Deleting...';
      try {
        const res = await fetch('/api/events', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ confirm: 'CLEAR' }),
        });
        if (!res.ok) throw new Error('Delete failed: ' + res.status);
        dlg.close();
        await loadPatterns();
      } catch (err) {
        alert(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Yes, Delete All Data';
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
