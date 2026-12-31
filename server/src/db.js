const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

// Implicit 30-day retention for 60s heartbeat + BMP280 environment rows (~43k rows/month)
const HEALTH_RETENTION_DAYS = 30;
const HEALTH_RETENTION_MS = HEALTH_RETENTION_DAYS * 24 * 3600 * 1000;

/**
 * Opens the SQLite database, ensures the schema exists, and returns small
 * repository functions. All SQL lives in this file.
 */
function openDb(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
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

    CREATE TABLE IF NOT EXISTS device_health (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      received_at      INTEGER NOT NULL,
      device_id        TEXT    NOT NULL,
      uptime_s         INTEGER NOT NULL,
      free_heap_kb     INTEGER NOT NULL,
      min_heap_kb      INTEGER NOT NULL,
      free_psram_kb    INTEGER NOT NULL,
      rssi_dbm         INTEGER NOT NULL,
      cpu0_pct         INTEGER NOT NULL,
      cpu1_pct         INTEGER NOT NULL,
      chip_temp_c      REAL,
      env_temp_c       REAL,
      env_pressure_hpa REAL,
      reset_reason     TEXT,
      source_ip        TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_device_health_dev_time
      ON device_health(device_id, received_at);

    CREATE INDEX IF NOT EXISTS idx_device_health_received_at
      ON device_health(received_at);
  `);

  // Backward-compatible migration for existing SQLite volumes created before BMP280 logging
  const existingCols = new Set(
    db.prepare(`PRAGMA table_info(device_health)`).all().map((c) => c.name)
  );
  if (!existingCols.has('env_temp_c')) {
    db.exec(`ALTER TABLE device_health ADD COLUMN env_temp_c REAL`);
  }
  if (!existingCols.has('env_pressure_hpa')) {
    db.exec(`ALTER TABLE device_health ADD COLUMN env_pressure_hpa REAL`);
  }

  const stmt = {
    insert: db.prepare(`
      INSERT INTO radar_events (received_at, esp_ts, presence, distance_cm, mode, source_ip)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    summary: db.prepare(`
      SELECT COUNT(*) AS total, MIN(received_at) AS first_at, MAX(received_at) AS last_at
      FROM radar_events
    `),
    recent: db.prepare(`
      SELECT id, received_at, esp_ts, presence, distance_cm, mode, source_ip
      FROM radar_events
      ORDER BY id DESC
      LIMIT ?
    `),
    since: db.prepare(`
      SELECT id, received_at, presence, distance_cm
      FROM radar_events
      WHERE received_at >= ?
      ORDER BY received_at ASC, id ASC
    `),
    between: db.prepare(`
      SELECT id, received_at, presence, distance_cm
      FROM radar_events
      WHERE received_at >= ? AND received_at <= ?
      ORDER BY received_at ASC, id ASC
    `),
    deleteAll: db.prepare(`DELETE FROM radar_events`),
    resetSeq: db.prepare(`DELETE FROM sqlite_sequence WHERE name = 'radar_events'`),
    insertHealth: db.prepare(`
      INSERT INTO device_health (
        received_at, device_id, uptime_s, free_heap_kb, min_heap_kb, free_psram_kb,
        rssi_dbm, cpu0_pct, cpu1_pct, chip_temp_c, env_temp_c, env_pressure_hpa,
        reset_reason, source_ip
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    pruneHealth: db.prepare(`DELETE FROM device_health WHERE received_at < ?`),
    firstHealthAt: db.prepare(`SELECT MIN(received_at) AS first_at FROM device_health`),
    latestHealthByDevice: db.prepare(`
      SELECT *
      FROM device_health
      WHERE id IN (SELECT MAX(id) FROM device_health GROUP BY device_id)
      ORDER BY device_id ASC
    `),
    recentHealth: db.prepare(`
      SELECT *
      FROM device_health
      ORDER BY id DESC
      LIMIT ?
    `),
    envBetween: db.prepare(`
      SELECT id, received_at, device_id, env_temp_c, env_pressure_hpa
      FROM device_health
      WHERE received_at >= ? AND received_at <= ?
        AND (env_temp_c IS NOT NULL OR env_pressure_hpa IS NOT NULL)
      ORDER BY received_at ASC, id ASC
    `),
  };

  return {
    insertEvent({ receivedAt, espTs, presence, distanceCm, mode, sourceIp }) {
      const r = stmt.insert.run(receivedAt, espTs, presence, distanceCm, mode, sourceIp);
      return Number(r.lastInsertRowid);
    },
    getSummary: () => stmt.summary.get(),
    listRecent: (limit) => stmt.recent.all(limit),
    listSince: (sinceMs) => stmt.since.all(sinceMs),
    listBetween: (startMs, endMs) => stmt.between.all(startMs, endMs),
    clearAll() {
      const r = stmt.deleteAll.run();
      stmt.resetSeq.run(); // next event starts again at #1
      return Number(r.changes || 0);
    },
    insertDeviceHealth(h) {
      const r = stmt.insertHealth.run(
        h.receivedAt,
        h.deviceId,
        h.uptimeS,
        h.freeHeapKb,
        h.minHeapKb,
        h.freePsramKb,
        h.rssiDbm,
        h.cpu0Pct,
        h.cpu1Pct,
        h.chipTempC ?? null,
        h.envTempC ?? null,
        h.envPressureHpa ?? null,
        h.resetReason,
        h.sourceIp
      );
      // Keep last 30 days of 60s heartbeats + BMP280 environment readings
      stmt.pruneHealth.run(h.receivedAt - HEALTH_RETENTION_MS);
      return Number(r.lastInsertRowid);
    },
    getFirstDeviceHealthAt: () => stmt.firstHealthAt.get()?.first_at || null,
    listLatestDeviceHealth: () => stmt.latestHealthByDevice.all(),
    listDeviceHealthHistory: (limit) => stmt.recentHealth.all(limit),
    listEnvBetween: (startMs, endMs) => stmt.envBetween.all(startMs, endMs),
    close: () => db.close(),
  };
}

module.exports = { openDb, HEALTH_RETENTION_DAYS };
