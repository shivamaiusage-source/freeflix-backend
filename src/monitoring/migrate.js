const pool = require('../config/db');

/* Monitoring schema migration. Runs at server start.
   Every statement is additive and idempotent (IF NOT EXISTS), so it is safe
   to run on every boot and never changes or drops existing data. A failure
   is logged and does not stop the server. */
const STATEMENTS = [
  // Base tables (already exist in production; created here for fresh databases)
  `CREATE TABLE IF NOT EXISTS mon_sessions (
     id          TEXT PRIMARY KEY,
     app         TEXT NOT NULL,
     origin      TEXT,
     user_agent  TEXT,
     screen_w    INTEGER,
     screen_h    INTEGER,
     started_at  TIMESTAMP DEFAULT NOW(),
     duration_ms INTEGER DEFAULT 0,
     click_count INTEGER DEFAULT 0,
     page_count  INTEGER DEFAULT 0,
     error_count INTEGER DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS mon_events (
     id         SERIAL PRIMARY KEY,
     session_id TEXT REFERENCES mon_sessions(id) ON DELETE CASCADE,
     type       TEXT,
     ts         BIGINT,
     x          INTEGER,
     y          INTEGER,
     target     TEXT,
     value      JSONB
   )`,

  // Client timestamp of the session's first event: duration is computed from
  // client clocks only, so server/client clock skew can't distort it.
  `ALTER TABLE mon_sessions ADD COLUMN IF NOT EXISTS first_ts BIGINT`,

  // Batches already stored, so a retried batch is never inserted twice.
  `CREATE TABLE IF NOT EXISTS mon_batches (
     session_id  TEXT NOT NULL REFERENCES mon_sessions(id) ON DELETE CASCADE,
     batch_id    TEXT NOT NULL,
     received_at TIMESTAMPTZ DEFAULT NOW(),
     PRIMARY KEY (session_id, batch_id)
   )`,

  // Indexes for the dashboard queries
  `CREATE INDEX IF NOT EXISTS mon_events_session_ts_idx ON mon_events (session_id, ts)`,
  `CREATE INDEX IF NOT EXISTS mon_events_type_ts_idx    ON mon_events (type, ts)`,
  `CREATE INDEX IF NOT EXISTS mon_sessions_started_idx  ON mon_sessions (started_at DESC)`,
  `CREATE INDEX IF NOT EXISTS mon_sessions_app_idx      ON mon_sessions (app, started_at DESC)`,
];

async function migrateMonitoring() {
  for (const sql of STATEMENTS) {
    try {
      await pool.query(sql);
    } catch (err) {
      console.error('monitoring migration step failed (server keeps running):', err.message, '\n', sql.split('\n')[0]);
      return false;
    }
  }
  console.log('✅ Monitoring schema up to date');
  return true;
}

module.exports = { migrateMonitoring, STATEMENTS };
