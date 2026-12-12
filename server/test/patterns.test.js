const test = require('node:test');
const assert = require('node:assert/strict');
const {
  analyzePatterns,
  summarizePath,
  resolveWindowRange,
} = require('../src/services/patterns');
const { openDb } = require('../src/db');

// Helper: build an epoch ms timestamp in Asia/Ho_Chi_Minh (+07:00)
const vnMs = (hh, mm, ss) => Date.parse(`2026-12-11T${hh}:${mm}:${ss}+07:00`);

test('summarizePath deduplicates clear-hold tail and caps long paths', () => {
  assert.deepEqual(summarizePath([343, 343, 343]), [343]);
  assert.deepEqual(summarizePath([207, 142, 107, 74, 161, 131, 131]), [207, 142, 107, 74, 161, 131]);
  // Long trajectory preserves entry, closest minimum, and exit
  const longPath = summarizePath([250, 210, 170, 130, 90, 55, 80, 120, 160, 200]);
  assert.equal(longPath[0], 250);
  assert.ok(longPath.includes(55));
  assert.equal(longPath[longPath.length - 1], 200);
});

test('analyzePatterns classifies passerby, close pass, and linger in local timezone', () => {
  const rows = [
    // Visit 1 (15:00): Passer-by — 7s duration, stayed 180-245 cm out
    { id: 1, received_at: vnMs('15', '00', '00'), presence: 1, distance_cm: 0 },
    { id: 2, received_at: vnMs('15', '00', '01'), presence: 1, distance_cm: 245 },
    { id: 3, received_at: vnMs('15', '00', '03'), presence: 1, distance_cm: 180 },
    { id: 4, received_at: vnMs('15', '00', '07'), presence: 0, distance_cm: 0 },

    // Visit 2 (16:10): Close Pass — 10s duration, stepped to 65 cm
    { id: 5, received_at: vnMs('16', '10', '00'), presence: 1, distance_cm: 0 },
    { id: 6, received_at: vnMs('16', '10', '02'), presence: 1, distance_cm: 150 },
    { id: 7, received_at: vnMs('16', '10', '04'), presence: 1, distance_cm: 65 },
    { id: 8, received_at: vnMs('16', '10', '10'), presence: 0, distance_cm: 0 },

    // Visit 3 (16:20): Lingered — 22s duration, stepped to 50 cm
    { id: 9, received_at: vnMs('16', '20', '00'), presence: 1, distance_cm: 0 },
    { id: 10, received_at: vnMs('16', '20', '03'), presence: 1, distance_cm: 50 },
    { id: 11, received_at: vnMs('16', '20', '22'), presence: 0, distance_cm: 0 },
  ];

  const report = analyzePatterns(rows, { tz: 'Asia/Ho_Chi_Minh', closeCm: 110, lingerSec: 15 });

  assert.equal(report.insights.total_visits, 3);
  assert.equal(report.insights.passerby_count, 1);
  assert.equal(report.insights.close_count, 1);
  assert.equal(report.insights.linger_count, 1);
  assert.equal(report.insights.busiest_hour.hour, '16');
  assert.equal(report.insights.passerby_hour.hour, '15');
  assert.equal(report.insights.closest_visit.min_cm, 50);
  assert.equal(report.insights.longest_visit.duration_s, 22);
});

test('analyzePatterns splits unclosed visits when gap exceeds 45s', () => {
  const rows = [
    { id: 1, received_at: vnMs('17', '00', '00'), presence: 1, distance_cm: 200 },
    { id: 2, received_at: vnMs('17', '00', '04'), presence: 1, distance_cm: 190 },
    // Missing OFF (e.g. ESP32 reboot), next ON arrives 2 minutes later
    { id: 3, received_at: vnMs('17', '02', '00'), presence: 1, distance_cm: 95 },
    { id: 4, received_at: vnMs('17', '02', '06'), presence: 0, distance_cm: 0 },
  ];

  const report = analyzePatterns(rows, { tz: 'Asia/Ho_Chi_Minh', closeCm: 110, lingerSec: 15 });
  assert.equal(report.insights.total_visits, 2);
});

test('db repository inserts, queries, and resets ID sequence on clearAll', () => {
  const repo = openDb(':memory:');
  try {
    const id1 = repo.insertEvent({
      receivedAt: 1700000000000,
      espTs: 1700000000,
      presence: 1,
      distanceCm: 120,
      mode: 'ASCII',
      sourceIp: '192.168.1.25',
    });
    assert.equal(id1, 1);
    assert.equal(repo.getSummary().total, 1);
    assert.equal(repo.listRecent(10).length, 1);

    const deleted = repo.clearAll();
    assert.equal(deleted, 1);
    assert.equal(repo.getSummary().total, 0);

    // ID should restart at 1 after clearAll
    const idAfterClear = repo.insertEvent({
      receivedAt: 1700000005000,
      espTs: 1700000005,
      presence: 0,
      distanceCm: 0,
      mode: 'ASCII',
      sourceIp: '192.168.1.25',
    });
    assert.equal(idAfterClear, 1);
  } finally {
    repo.close();
  }
});

test('device_health stores latest per device, prunes >7d rows, and survives clearAll', () => {
  const repo = openDb(':memory:');
  try {
    const now = 1797000000000;
    const eightDaysAgo = now - 8 * 24 * 3600 * 1000;

    repo.insertDeviceHealth({
      receivedAt: eightDaysAgo,
      deviceId: 'old-board',
      uptimeS: 100,
      freeHeapKb: 180,
      minHeapKb: 160,
      freePsramKb: 0,
      rssiDbm: -65,
      cpu0Pct: 5,
      cpu1Pct: 2,
      chipTempC: 49.5,
      resetReason: 'POWERON',
      sourceIp: '192.168.1.30',
    });

    repo.insertDeviceHealth({
      receivedAt: now,
      deviceId: 'esp32cam-ld2420',
      uptimeS: 3600,
      freeHeapKb: 192,
      minHeapKb: 170,
      freePsramKb: 4092,
      rssiDbm: -58,
      cpu0Pct: 8,
      cpu1Pct: 3,
      chipTempC: 53.3,
      resetReason: 'POWERON',
      sourceIp: '192.168.1.25',
    });

    // Clearing radar_events should not touch device_health, and >7d old-board row should be pruned
    repo.clearAll();
    const latest = repo.listLatestDeviceHealth();
    assert.equal(latest.length, 1);
    assert.equal(latest[0].device_id, 'esp32cam-ld2420');
    assert.equal(latest[0].cpu0_pct, 8);
  } finally {
    repo.close();
  }
});

test('resolveWindowRange and chronological timeline end at now with adaptive buckets', () => {
  const tz = 'Asia/Ho_Chi_Minh';
  const nowMs = Date.parse('2026-12-12T18:05:00+07:00');

  // "today" starts at 00:00:00+07:00 on 2026-12-12
  const todayRange = resolveWindowRange('today', { nowMs, tz });
  assert.equal(todayRange.startMs, Date.parse('2026-12-12T00:00:00+07:00'));
  assert.equal(todayRange.endMs, nowMs);

  // "yesterday" spans strictly 2026-12-11 00:00:00.000 -> 23:59:59.999 (+07:00)
  const yestRange = resolveWindowRange('yesterday', { nowMs, tz });
  assert.equal(yestRange.startMs, Date.parse('2026-12-11T00:00:00+07:00'));
  assert.equal(yestRange.endMs, Date.parse('2026-12-12T00:00:00+07:00') - 1);

  // "yesterday_now" spans yesterday 00:00 -> now
  const ynRange = resolveWindowRange('yesterday_now', { nowMs, tz });
  assert.equal(ynRange.startMs, Date.parse('2026-12-11T00:00:00+07:00'));
  assert.equal(ynRange.endMs, nowMs);

  // "6h" uses 15-minute buckets; "24h" uses 1-hour buckets ending at current hour (12-12 18:00)
  const sixH = resolveWindowRange('6h', { nowMs, tz });
  const rep6 = analyzePatterns([], { tz, closeCm: 110, lingerSec: 15, startMs: sixH.startMs, endMs: sixH.endMs });
  assert.equal(rep6.timeline.step_label, '15m');

  const dayRange = resolveWindowRange('24h', { nowMs, tz });
  const rows = [
    { id: 1, received_at: Date.parse('2026-12-12T18:01:00+07:00'), presence: 1, distance_cm: 85 },
    { id: 2, received_at: Date.parse('2026-12-12T18:01:09+07:00'), presence: 0, distance_cm: 0 },
  ];
  const rep24 = analyzePatterns(rows, {
    tz,
    closeCm: 110,
    lingerSec: 15,
    startMs: dayRange.startMs,
    endMs: dayRange.endMs,
  });
  assert.equal(rep24.timeline.step_label, '1h');
  const lastBucket = rep24.timeline.buckets[rep24.timeline.buckets.length - 1];
  assert.equal(lastBucket.label, '12-12 18:00');
  assert.equal(lastBucket.visits, 1);
});
