const crypto = require('crypto');
const pool = require('../config/db');
const { APPS, validateEventsPayload, validateSessionPayload, intParam, parseBody } = require('./validate');

const RETENTION_DAYS = intParam(process.env.MON_RETENTION_DAYS, 30, 1, 365);
const MAX_DURATION_MS = 24 * 3600 * 1000; // ignore garbage client clocks beyond a day

// Never send internal error text to clients; log it instead.
const fail = (res, where, err) => {
  console.error(`${where} error:`, err.message);
  res.status(500).json({ error: 'Internal error' });
};

// ── CREATE SESSION ──
const createSession = async (req, res) => {
  const s = validateSessionPayload(req.body);
  if (s.error) return res.status(400).json({ error: s.error });
  try {
    await pool.query(
      `INSERT INTO mon_sessions (id, app, origin, user_agent, screen_w, screen_h)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET
         origin     = COALESCE(mon_sessions.origin, EXCLUDED.origin),
         user_agent = COALESCE(mon_sessions.user_agent, EXCLUDED.user_agent),
         screen_w   = COALESCE(mon_sessions.screen_w, EXCLUDED.screen_w),
         screen_h   = COALESCE(mon_sessions.screen_h, EXCLUDED.screen_h)`,
      [s.id, s.app, s.origin, s.userAgent, s.screenW, s.screenH]
    );
    res.json({ ok: true });
  } catch (err) { fail(res, 'createSession', err); }
};

// ── BATCH INSERT EVENTS ──
// One transaction per batch: the session row (created if /session failed),
// the dedupe record, all events and the counters commit together or not at all.
const addEvents = async (req, res) => {
  const p = validateEventsPayload(req.body);
  if (p.error) return res.status(400).json({ error: p.error });
  if (!p.events.length) return res.json({ ok: true, accepted: 0, rejected: p.rejected });

  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const tsList = p.events.map(e => e.ts);
    const minTs = Math.min(...tsList), maxTs = Math.max(...tsList);

    // Events can arrive before (or without) a successful POST /session: create a minimal
    // session row then. Only attempted when the row is missing, and inside a savepoint,
    // so a schema constraint on the minimal row can never block events of existing sessions.
    await client.query('SAVEPOINT ensure_session');
    try {
      await client.query(
        `INSERT INTO mon_sessions (id, app, started_at)
         SELECT $1, $2, to_timestamp($3 / 1000.0)
         WHERE NOT EXISTS (SELECT 1 FROM mon_sessions WHERE id = $1)
         ON CONFLICT (id) DO NOTHING`,
        [p.sessionId, p.app || 'Unknown', minTs]
      );
    } catch (err) {
      console.error('addEvents: could not create session row:', err.message);
      await client.query('ROLLBACK TO SAVEPOINT ensure_session');
    }

    if (p.batchId) {
      const fresh = await client.query(
        `INSERT INTO mon_batches (session_id, batch_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [p.sessionId, p.batchId]
      );
      if (fresh.rowCount === 0) { // a retry of a batch we already stored
        await client.query('ROLLBACK');
        return res.json({ ok: true, duplicate: true, accepted: 0, rejected: p.rejected });
      }
    }

    const col = k => p.events.map(e => e[k]);
    await client.query(
      `INSERT INTO mon_events (session_id, type, ts, x, y, target, value)
       SELECT $1, t.type, t.ts, t.x, t.y, t.target, t.value
       FROM unnest($2::text[], $3::bigint[], $4::int[], $5::int[], $6::text[], $7::jsonb[])
         AS t(type, ts, x, y, target, value)`,
      [p.sessionId, col('type'), col('ts'), col('x'), col('y'), col('target'),
       p.events.map(e => (e.value === null ? null : JSON.stringify(e.value)))]
    );

    const count = t => p.events.filter(e => e.type === t).length;
    await client.query(
      `UPDATE mon_sessions SET
         click_count = click_count + $1,
         error_count = error_count + $2,
         page_count  = page_count  + $3,
         first_ts    = LEAST(COALESCE(first_ts, $4::bigint), $4::bigint),
         duration_ms = GREATEST(COALESCE(duration_ms, 0),
                         LEAST($6::bigint, $5::bigint - LEAST(COALESCE(first_ts, $4::bigint), $4::bigint)))::int
       WHERE id = $7`,
      [count('click'), count('error'), count('nav'), minTs, maxTs, MAX_DURATION_MS, p.sessionId]
    );

    await client.query('COMMIT');
    res.json({ ok: true, accepted: p.events.length, rejected: p.rejected });
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    fail(res, 'addEvents', err);
  } finally {
    client?.release();
  }
};

// ── GET ALL SESSIONS ──
const getSessions = async (req, res) => {
  try {
    const limit = intParam(req.query.limit, 50, 1, 100);
    const offset = intParam(req.query.offset, 0, 0, 1_000_000);
    const where = [], params = [];
    if (APPS.includes(req.query.app)) { params.push(req.query.app); where.push(`app = $${params.length}`); }
    if (req.query.errors_only === 'true') where.push('error_count > 0');
    const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';

    const [rows, total] = await Promise.all([
      pool.query(`SELECT * FROM mon_sessions ${whereClause} ORDER BY started_at DESC
                  LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]),
      pool.query(`SELECT COUNT(*) FROM mon_sessions ${whereClause}`, params),
    ]);
    res.json({ sessions: rows.rows, total: parseInt(total.rows[0].count, 10), limit, offset });
  } catch (err) { fail(res, 'getSessions', err); }
};

// ── GET SESSION EVENTS (for replay) ──
const MAX_DETAIL_EVENTS = 5000;
const getSessionEvents = async (req, res) => {
  try {
    const { id } = req.params;
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) return res.status(404).json({ error: 'Session not found' });
    const session = await pool.query('SELECT * FROM mon_sessions WHERE id = $1', [id]);
    if (!session.rows.length) return res.status(404).json({ error: 'Session not found' });
    const events = await pool.query(
      'SELECT * FROM mon_events WHERE session_id = $1 ORDER BY ts ASC, id ASC LIMIT $2', [id, MAX_DETAIL_EVENTS + 1]
    );
    const truncated = events.rows.length > MAX_DETAIL_EVENTS;
    res.json({ session: session.rows[0], events: events.rows.slice(0, MAX_DETAIL_EVENTS), truncated });
  } catch (err) { fail(res, 'getSessionEvents', err); }
};

// ── GET STATS ──
const getStats = async (req, res) => {
  try {
    const [totals, byApp] = await Promise.all([
      pool.query(`
        SELECT COUNT(*)                         AS total_sessions,
               COALESCE(SUM(click_count), 0)    AS total_clicks,
               COALESCE(SUM(error_count), 0)    AS total_errors,
               COALESCE(SUM(page_count), 0)     AS total_navigations,
               COALESCE(AVG(duration_ms), 0)    AS avg_duration_ms
        FROM mon_sessions`),
      pool.query(`SELECT app, COUNT(*)::int AS sessions FROM mon_sessions GROUP BY app ORDER BY sessions DESC`),
    ]);
    const apps = byApp.rows;
    const n = name => String(apps.find(a => a.app === name)?.sessions ?? 0);
    res.json({
      ...totals.rows[0],
      // per-app fields kept for older dashboards
      freeflix_sessions: n('FreeFlix'), rag_sessions: n('RAG'),
      portfolio_sessions: n('Portfolio'), monitoring_sessions: n('Monitoring'), toolkit_sessions: n('Toolkit'),
      apps,
    });
  } catch (err) { fail(res, 'getStats', err); }
};

// ── ERROR GROUPS ──
// Same message (digits normalised, so "id 41" and "id 97" group together) from the same source = one group.
const getErrorGroups = async (req, res) => {
  try {
    const days = intParam(req.query.days, 7, 1, 90);
    const since = Date.now() - days * 86400000;
    const r = await pool.query(`
      WITH errs AS (
        SELECT e.session_id, e.ts, e.target, s.app,
               COALESCE(e.value->>'message', '(no message)') AS message,
               md5(regexp_replace(COALESCE(e.value->>'message', ''), '[0-9]+', 'N', 'g') || '|' || COALESCE(e.target, '')) AS fingerprint
        FROM mon_events e JOIN mon_sessions s ON s.id = e.session_id
        WHERE e.type = 'error' AND e.ts >= $1
      )
      SELECT fingerprint,
             (array_agg(message ORDER BY ts DESC))[1]    AS message,
             (array_agg(target ORDER BY ts DESC))[1]     AS source,
             COUNT(*)::int                               AS occurrences,
             COUNT(DISTINCT session_id)::int             AS sessions,
             MIN(ts)                                     AS first_ts,
             MAX(ts)                                     AS last_ts,
             array_agg(DISTINCT app)                     AS apps,
             (array_agg(session_id ORDER BY ts DESC))[1] AS latest_session
      FROM errs GROUP BY fingerprint
      ORDER BY occurrences DESC, last_ts DESC LIMIT 50`, [since]);
    res.json({ days, groups: r.rows });
  } catch (err) { fail(res, 'getErrorGroups', err); }
};

// ── WEB VITALS (p75, the percentile Google reports) ──
// percentile_cont skips NULLs, so browsers that can't measure a metric don't skew it.
const VITALS_SQL = `
  percentile_cont(0.75) WITHIN GROUP (ORDER BY (value->>'lcp')::float)  AS lcp,
  percentile_cont(0.75) WITHIN GROUP (ORDER BY (value->>'cls')::float)  AS cls,
  percentile_cont(0.75) WITHIN GROUP (ORDER BY (value->>'inp')::float)  AS inp,
  percentile_cont(0.75) WITHIN GROUP (ORDER BY (value->>'fcp')::float)  AS fcp,
  percentile_cont(0.75) WITHIN GROUP (ORDER BY (value->>'ttfb')::float) AS ttfb,
  COUNT(*)::int             AS samples,
  COUNT(value->>'lcp')::int AS lcp_samples,
  COUNT(value->>'inp')::int AS inp_samples`;
const getVitals = async (req, res) => {
  try {
    const days = intParam(req.query.days, 7, 1, 90);
    const since = Date.now() - days * 86400000;
    const [overall, pages] = await Promise.all([
      pool.query(`SELECT ${VITALS_SQL} FROM mon_events WHERE type = 'vitals' AND ts >= $1`, [since]),
      // Path segments that look like ids (6+ chars containing a digit, e.g. a session id or
      // a movie id) become ":id", so /monitoring/session/<id> pages form one route.
      pool.query(`SELECT regexp_replace(COALESCE(value->>'path', '/'), '/(?=[^/]*[0-9])[^/]{6,}', '/:id', 'g') AS path, ${VITALS_SQL}
                  FROM mon_events WHERE type = 'vitals' AND ts >= $1
                  GROUP BY 1 ORDER BY samples DESC LIMIT 15`, [since]),
    ]);
    res.json({ days, overall: overall.rows[0], pages: pages.rows });
  } catch (err) { fail(res, 'getVitals', err); }
};

// ── UPDATE SESSION APP ──
const updateSessionApp = async (req, res) => {
  const body = parseBody(req.body) || {};
  if (!APPS.includes(body.app)) return res.status(400).json({ error: 'unknown app' });
  try {
    await pool.query('UPDATE mon_sessions SET app = $1 WHERE id = $2', [body.app, req.params.id]);
    res.json({ ok: true });
  } catch (err) { fail(res, 'updateSessionApp', err); }
};

// ── RETENTION ──
async function runRetention() {
  const r = await pool.query(
    `DELETE FROM mon_sessions WHERE started_at < NOW() - make_interval(days => $1)`, [RETENTION_DAYS]
  );
  return r.rowCount;
}

// Manual trigger, protected by a shared secret. Cleanup also runs automatically (see index.js).
const cleanupSessions = async (req, res) => {
  const key = process.env.MON_CLEANUP_KEY;
  const given = req.get('x-cleanup-key') || '';
  const ok = !!key && given.length === key.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key));
  if (!ok) return res.status(403).json({ error: 'forbidden' });
  try {
    const deleted = await runRetention();
    res.json({ message: 'Cleanup complete', deleted, retentionDays: RETENTION_DAYS });
  } catch (err) { fail(res, 'cleanupSessions', err); }
};

// GET /cleanup used to delete data for anyone who called it. It now deletes
// nothing but still answers 200, so a keep-alive ping pointing at it keeps working.
const cleanupInfo = (req, res) => res.json({
  message: process.env.MON_RETENTION_DAYS
    ? `Cleanup runs automatically every 24 h (retention ${RETENTION_DAYS} days). Manual runs: POST with x-cleanup-key.`
    : 'Automatic cleanup is off (set MON_RETENTION_DAYS to enable). Manual runs: POST with x-cleanup-key.',
});

module.exports = {
  createSession, addEvents, getSessions, getSessionEvents, getStats,
  getErrorGroups, getVitals, updateSessionApp, cleanupSessions, cleanupInfo, runRetention,
};
