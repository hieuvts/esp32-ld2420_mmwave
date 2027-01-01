// Pure pattern-analysis logic: no Express, no SQLite. Easy to unit test.

const MAX_GAP_MS = 45000; // ON rows further apart than this (without OFF) split into separate visits

// Cache Intl formatters per timezone so date/hour bucketing respects TZ
const hourFormatters = new Map();
const partsFormatters = new Map();

function getHourInTz(ms, tz) {
  let fmt = hourFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' });
    hourFormatters.set(tz, fmt);
  }
  return fmt.format(new Date(ms));
}

function getPartsInTz(ms, tz) {
  let fmt = partsFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    partsFormatters.set(tz, fmt);
  }
  const out = {};
  for (const p of fmt.formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = p.value;
  }
  return out;
}

function tzOffsetMsAt(epochMs, tz) {
  const p = getPartsInTz(epochMs, tz);
  const wallAsUtc = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second)
  );
  return wallAsUtc - Math.floor(epochMs / 1000) * 1000;
}

// Compute exact 00:00:00.000 local midnight in `tz` (`dayOffset = 0` today, `-1` yesterday)
function startOfLocalDayMs(refMs, tz, dayOffset = 0) {
  const p = getPartsInTz(refMs, tz);
  const guessUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day) + dayOffset, 0, 0, 0);
  const candidate = guessUtc - tzOffsetMsAt(guessUtc, tz);
  return guessUtc - tzOffsetMsAt(candidate, tz);
}

const VALID_WINDOWS = new Set([
  '6h',
  '12h',
  '24h',
  'today',
  'yesterday',
  'yesterday_now',
  '7d',
  '30d',
  'all',
]);

/**
 * Resolve a preset window key into { window, startMs, endMs } in the configured timezone.
 */
function resolveWindowRange(winKey, { nowMs = Date.now(), tz = 'UTC', firstAtMs = null } = {}) {
  const win = VALID_WINDOWS.has(winKey) ? winKey : '24h';
  const HOUR = 3600 * 1000;
  const DAY = 24 * HOUR;

  switch (win) {
    case '6h':
      return { window: win, startMs: nowMs - 6 * HOUR, endMs: nowMs };
    case '12h':
      return { window: win, startMs: nowMs - 12 * HOUR, endMs: nowMs };
    case '24h':
      return { window: win, startMs: nowMs - 24 * HOUR, endMs: nowMs };
    case 'today':
      return { window: win, startMs: startOfLocalDayMs(nowMs, tz, 0), endMs: nowMs };
    case 'yesterday': {
      const start = startOfLocalDayMs(nowMs, tz, -1);
      const end = startOfLocalDayMs(nowMs, tz, 0) - 1;
      return { window: win, startMs: start, endMs: end };
    }
    case 'yesterday_now':
      return { window: win, startMs: startOfLocalDayMs(nowMs, tz, -1), endMs: nowMs };
    case '7d':
      return { window: win, startMs: nowMs - 7 * DAY, endMs: nowMs };
    case '30d':
      return { window: win, startMs: nowMs - 30 * DAY, endMs: nowMs };
    case 'all': {
      const start = firstAtMs ? Math.min(firstAtMs, nowMs - HOUR) : nowMs - 24 * HOUR;
      return { window: 'all', startMs: start, endMs: nowMs };
    }
  }
}

// Collapse repeated distances (e.g. LD2420's clear-hold tail) into a short movement path
function summarizePath(dists) {
  const dedup = [];
  for (const d of dists) {
    if (dedup.length === 0 || dedup[dedup.length - 1] !== d) dedup.push(d);
  }
  if (dedup.length <= 6) return dedup;

  const minIdx = dedup.indexOf(Math.min(...dedup));
  const indices = new Set([0, 1, minIdx, dedup.length - 2, dedup.length - 1]);
  return [...indices].sort((a, b) => a - b).map((i) => dedup[i]);
}

function classify(durationS, minCm, { closeCm, lingerSec }) {
  if (durationS >= lingerSec) return 'linger';
  if (minCm > 0 && minCm <= closeCm) return 'close';
  return 'passerby';
}

// Stitch raw ON / distance / OFF rows (sorted by time) into visits
function stitchVisits(rows, { tz, closeCm, lingerSec, now = Date.now() }) {
  const visits = [];
  let cur = null;

  const finalize = (v, endMs, ongoing) => {
    const durationS = Math.max(0, Number(((endMs - v.startMs) / 1000).toFixed(1)));
    const minCm = v.dists.length ? Math.min(...v.dists) : 0;
    const maxCm = v.dists.length ? Math.max(...v.dists) : 0;
    visits.push({
      visit_no: visits.length + 1,
      start_at: v.startMs,
      end_at: endMs,
      hour: getHourInTz(v.startMs, tz),
      duration_s: durationS,
      min_cm: minCm,
      max_cm: maxCm,
      samples: v.samples,
      kind: classify(durationS, minCm, { closeCm, lingerSec }),
      ongoing,
      path: summarizePath(v.dists),
    });
  };

  for (const r of rows) {
    if (r.presence === 1) {
      if (cur && r.received_at - cur.lastMs > MAX_GAP_MS) {
        finalize(cur, cur.lastMs, false);
        cur = null;
      }
      if (!cur) cur = { startMs: r.received_at, lastMs: r.received_at, samples: 0, dists: [] };
      cur.lastMs = r.received_at;
      cur.samples++;
      if (r.distance_cm > 0) cur.dists.push(r.distance_cm);
    } else if (cur) {
      finalize(cur, r.received_at, false);
      cur = null;
    }
  }

  if (cur) {
    const ongoing = now - cur.lastMs < MAX_GAP_MS;
    finalize(cur, ongoing ? Math.max(cur.lastMs, now) : cur.lastMs, ongoing);
  }

  return visits;
}

/**
 * Build chronological timeline buckets from `startMs` through `endMs` so the rightmost bar
 * is always the end of the selected window (e.g. right now) with real dates + times.
 */
function buildTimeline(visits, { startMs, endMs, tz }) {
  const MIN = 60 * 1000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  const span = Math.max(HOUR, endMs - startMs);

  let stepMs = HOUR;
  let stepLabel = '1h';
  if (span <= 6.5 * HOUR) {
    stepMs = 15 * MIN;
    stepLabel = '15m';
  } else if (span <= 14 * HOUR) {
    stepMs = 30 * MIN;
    stepLabel = '30m';
  } else if (span <= 72 * HOUR) {
    stepMs = HOUR;
    stepLabel = '1h';
  } else if (span <= 14 * DAY) {
    stepMs = 3 * HOUR;
    stepLabel = '3h';
  } else {
    stepMs = DAY;
    stepLabel = '1d';
  }

  const buckets = [];
  const indexByKey = new Map();

  if (stepMs === DAY) {
    let cursor = startOfLocalDayMs(startMs, tz, 0);
    let dayIdx = 0;
    const baseParts = getPartsInTz(cursor, tz);
    while (cursor <= endMs && buckets.length < 400) {
      const p = getPartsInTz(cursor, tz);
      const dayKey = `${p.year}-${p.month}-${p.day}`;
      indexByKey.set(dayKey, buckets.length);
      buckets.push({
        ts: cursor,
        label: `${p.month}-${p.day}`,
        full_label: dayKey,
        visits: 0,
        linger: 0,
        close: 0,
        passerby: 0,
        occupied_s: 0,
        closest_cm: null,
      });
      dayIdx++;
      cursor = startOfLocalDayMs(
        Date.UTC(Number(baseParts.year), Number(baseParts.month) - 1, Number(baseParts.day) + dayIdx, 12, 0, 0),
        tz,
        0
      );
    }

    for (const v of visits) {
      const vp = getPartsInTz(v.start_at, tz);
      const idx = indexByKey.get(`${vp.year}-${vp.month}-${vp.day}`);
      if (typeof idx === 'number') addVisitToBucket(buckets[idx], v);
    }
  } else {
    const firstSlot = Math.floor(startMs / stepMs) * stepMs;
    const lastSlot = Math.floor(endMs / stepMs) * stepMs;
    const firstP = getPartsInTz(firstSlot, tz);
    const lastP = getPartsInTz(lastSlot, tz);
    const sameDay =
      firstP.year === lastP.year && firstP.month === lastP.month && firstP.day === lastP.day;

    for (let ts = firstSlot; ts <= lastSlot && buckets.length < 500; ts += stepMs) {
      const p = getPartsInTz(ts, tz);
      const hm = `${p.hour}:${p.minute}`;
      indexByKey.set(ts, buckets.length);
      buckets.push({
        ts,
        label: sameDay ? hm : `${p.month}-${p.day} ${hm}`,
        full_label: `${p.year}-${p.month}-${p.day} ${hm}`,
        visits: 0,
        linger: 0,
        close: 0,
        passerby: 0,
        occupied_s: 0,
        closest_cm: null,
      });
    }

    for (const v of visits) {
      const slot = Math.floor(v.start_at / stepMs) * stepMs;
      const idx = indexByKey.get(slot);
      if (typeof idx === 'number') addVisitToBucket(buckets[idx], v);
    }
  }

  return { step_ms: stepMs, step_label: stepLabel, start_at: startMs, end_at: endMs, buckets };
}

function addVisitToBucket(b, v) {
  b.visits++;
  b[v.kind]++;
  b.occupied_s = Number((b.occupied_s + v.duration_s).toFixed(1));
  if (v.min_cm > 0 && (b.closest_cm === null || v.min_cm < b.closest_cm)) {
    b.closest_cm = v.min_cm;
  }
}

// Aggregate visits into 24 hourly buckets ("00".."23") plus headline insights
function buildReport(visits, timelineOpts = null) {
  const hours = Array.from({ length: 24 }, (_, h) => ({
    hour: String(h).padStart(2, '0'),
    visits: 0,
    linger: 0,
    close: 0,
    passerby: 0,
    occupied_s: 0,
    closest_cm: null,
  }));

  const counts = { linger: 0, close: 0, passerby: 0 };
  let closestVisit = null;
  let longestVisit = null;

  for (const v of visits) {
    const b = hours[Number(v.hour)];
    addVisitToBucket(b, v);
    counts[v.kind]++;
    if (v.min_cm > 0 && (!closestVisit || v.min_cm < closestVisit.min_cm)) closestVisit = v;
    if (!longestVisit || v.duration_s > longestVisit.duration_s) longestVisit = v;
  }

  const pickTop = (list, key) =>
    list.length ? [...list].sort((a, b) => b[key] - a[key] || b.occupied_s - a.occupied_s)[0] : null;

  const out = {
    insights: {
      total_visits: visits.length,
      linger_count: counts.linger,
      close_count: counts.close,
      passerby_count: counts.passerby,
      busiest_hour: pickTop(hours.filter((h) => h.visits > 0), 'visits'),
      passerby_hour: pickTop(hours.filter((h) => h.passerby > 0), 'passerby'),
      closest_visit: closestVisit,
      longest_visit: longestVisit,
    },
    hours,
    visits: visits.slice(-100).reverse(), // newest first
  };

  if (timelineOpts) {
    out.timeline = buildTimeline(visits, timelineOpts);
  }
  return out;
}

function analyzePatterns(rows, opts) {
  const visits = stitchVisits(rows, opts);
  const timelineOpts =
    typeof opts.startMs === 'number' && typeof opts.endMs === 'number'
      ? { startMs: opts.startMs, endMs: opts.endMs, tz: opts.tz }
      : null;
  return buildReport(visits, timelineOpts);
}

/**
 * Build an adaptive BMP280 temperature/pressure series from device_health rows,
 * preserving exact raw min/max stats while keeping long 7d/30d payloads compact.
 */
function buildEnvSeries(rows, { startMs, endMs, tz = 'UTC', window = '24h' }) {
  let tempMin = null;
  let tempMax = null;
  let pressMin = null;
  let pressMax = null;

  for (const r of rows) {
    if (typeof r.env_temp_c === 'number') {
      tempMin = tempMin === null ? r.env_temp_c : Math.min(tempMin, r.env_temp_c);
      tempMax = tempMax === null ? r.env_temp_c : Math.max(tempMax, r.env_temp_c);
    }
    if (typeof r.env_pressure_hpa === 'number') {
      pressMin = pressMin === null ? r.env_pressure_hpa : Math.min(pressMin, r.env_pressure_hpa);
      pressMax = pressMax === null ? r.env_pressure_hpa : Math.max(pressMax, r.env_pressure_hpa);
    }
  }

  const MIN = 60 * 1000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  const span = Math.max(HOUR, endMs - startMs);

  let bucketMs = 0;
  let stepLabel = '5m';
  if (span > 7.5 * DAY) {
    bucketMs = HOUR;
    stepLabel = '1h avg';
  } else if (span > 25 * HOUR) {
    bucketMs = 15 * MIN;
    stepLabel = '15m avg';
  } else if (span > 12.5 * HOUR) {
    bucketMs = 2 * MIN;
    stepLabel = '2m avg';
  }

  let points;
  if (bucketMs === 0 || rows.length <= 720) {
    if (rows.length <= 720) stepLabel = '5m';
    points = rows.map((r) => ({
      ts: r.received_at,
      temp_c: r.env_temp_c,
      pressure_hpa: r.env_pressure_hpa,
    }));
  } else {
    const grouped = new Map();
    for (const r of rows) {
      const slot = Math.floor(r.received_at / bucketMs) * bucketMs;
      let g = grouped.get(slot);
      if (!g) {
        g = { ts: slot, tSum: 0, tCnt: 0, pSum: 0, pCnt: 0 };
        grouped.set(slot, g);
      }
      if (typeof r.env_temp_c === 'number') {
        g.tSum += r.env_temp_c;
        g.tCnt++;
      }
      if (typeof r.env_pressure_hpa === 'number') {
        g.pSum += r.env_pressure_hpa;
        g.pCnt++;
      }
    }
    points = [...grouped.values()].map((g) => ({
      ts: g.ts,
      temp_c: g.tCnt ? Number((g.tSum / g.tCnt).toFixed(2)) : null,
      pressure_hpa: g.pCnt ? Number((g.pSum / g.pCnt).toFixed(2)) : null,
    }));
  }

  return {
    window,
    start_at: startMs,
    end_at: endMs,
    tz,
    step_label: stepLabel,
    stats: {
      count: rows.length,
      temp_min: tempMin,
      temp_max: tempMax,
      pressure_min: pressMin,
      pressure_max: pressMax,
    },
    points,
  };
}

module.exports = {
  analyzePatterns,
  stitchVisits,
  buildReport,
  buildTimeline,
  buildEnvSeries,
  resolveWindowRange,
  startOfLocalDayMs,
  summarizePath,
  classify,
  getHourInTz,
};
