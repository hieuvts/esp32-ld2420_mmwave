const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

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
  `);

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
    deleteAll: db.prepare(`DELETE FROM radar_events`),
    resetSeq: db.prepare(`DELETE FROM sqlite_sequence WHERE name = 'radar_events'`),
  };

  return {
    insertEvent({ receivedAt, espTs, presence, distanceCm, mode, sourceIp }) {
      const r = stmt.insert.run(receivedAt, espTs, presence, distanceCm, mode, sourceIp);
      return Number(r.lastInsertRowid);
    },
    getSummary: () => stmt.summary.get(),
    listRecent: (limit) => stmt.recent.all(limit),
    listSince: (sinceMs) => stmt.since.all(sinceMs),
    clearAll() {
      const r = stmt.deleteAll.run();
      stmt.resetSeq.run(); // next event starts again at #1
      return Number(r.changes || 0);
    },
    close: () => db.close(),
  };
}

module.exports = { openDb };
