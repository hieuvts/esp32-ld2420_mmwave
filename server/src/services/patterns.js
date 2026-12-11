// Pure pattern-analysis logic: no Express, no SQLite. Easy to unit test.

const MAX_GAP_MS = 45000; // ON rows further apart than this (without OFF) split into separate visits

// Cache one Intl formatter per timezone so hour bucketing ("00".."23") respects TZ
const hourFormatters = new Map();
function getHourInTz(ms, tz) {
  let fmt = hourFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' });
    hourFormatters.set(tz, fmt);
  }
  return fmt.format(new Date(ms));
}

// Collapse repeated distances (e.g. LD2420's clear-hold tail) into a short movement path
function summarizePath(dists) {
  const dedup = [];
  for (const d of dists) {
    if (dedup.length === 0 || dedup[dedup.length - 1] !== d) dedup.push(d);
  }
  if (dedup.length <= 6) return dedup;

  // Long visit: keep entry, closest approach and exit waypoints only
  const minIdx = dedup.indexOf(Math.min(...dedup));
  const indices = new Set([0, 1, minIdx, dedup.length - 2, dedup.length - 1]);
  return [...indices].sort((a, b) => a - b).map((i) => dedup[i]);
}

/**
 * Classification of a visit:
 *  - "linger"   : duration_s >= lingerSec
 *  - "close"    : shorter, but came within closeCm
 *  - "passerby" : shorter and stayed farther than closeCm
 */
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
      // Missing OFF (e.g. ESP32 reboot): close the previous visit after a long gap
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

  // A visit that is still happening right now
  if (cur) {
    const ongoing = now - cur.lastMs < MAX_GAP_MS;
    finalize(cur, ongoing ? Math.max(cur.lastMs, now) : cur.lastMs, ongoing);
  }

  return visits;
}

// Aggregate visits into 24 hourly buckets plus headline insights
function buildReport(visits) {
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
    b.visits++;
    b[v.kind]++;
    b.occupied_s = Number((b.occupied_s + v.duration_s).toFixed(1));
    if (v.min_cm > 0 && (b.closest_cm === null || v.min_cm < b.closest_cm)) b.closest_cm = v.min_cm;

    counts[v.kind]++;
    if (v.min_cm > 0 && (!closestVisit || v.min_cm < closestVisit.min_cm)) closestVisit = v;
    if (!longestVisit || v.duration_s > longestVisit.duration_s) longestVisit = v;
  }

  const pickTop = (list, key) =>
    list.length ? [...list].sort((a, b) => b[key] - a[key] || b.occupied_s - a.occupied_s)[0] : null;

  return {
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
}

function analyzePatterns(rows, opts) {
  return buildReport(stitchVisits(rows, opts));
}

module.exports = { analyzePatterns, stitchVisits, buildReport, summarizePath, classify, getHourInTz };
