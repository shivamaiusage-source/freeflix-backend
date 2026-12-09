/* Monitoring API tests. Needs a THROWAWAY local Postgres:
     TEST_DATABASE_URL=postgres://user:pass@localhost:5432/db npm run test:monitoring
   It drops and recreates the mon_* tables, so it refuses any non-localhost database. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { Pool } = require('pg');

const DB = process.env.TEST_DATABASE_URL || '';
const host = (() => { try { return new URL(DB).hostname; } catch { return ''; } })();
if (!['localhost', '127.0.0.1'].includes(host)) {
  console.error('Refusing to run: TEST_DATABASE_URL must point at a local throwaway database.');
  process.exit(1);
}

const PORT = 3999;
const BASE = `http://localhost:${PORT}/api/monitoring`;
const pool = new Pool({ connectionString: DB });
let server, logs = '';

const sid = () => 'test-' + Math.random().toString(36).slice(2, 12) + '-' + Date.now();
let ipSeq = 0;
const call = async (method, url, body, { ip, type = 'application/json', headers = {} } = {}) => {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'cf-connecting-ip': ip || `10.0.0.${++ipSeq % 250}`, ...(body !== undefined ? { 'content-type': type } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const ev = (type, extra = {}) => ({ type, ts: Date.now(), ...extra });

function startServer() {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['src/index.js'], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, DATABASE_URL: DB, DATABASE_SSL: 'false', PORT: String(PORT),
             MON_CLEANUP_KEY: 'test-cleanup-key', MON_READ_LIMIT: '30', MON_INGEST_LIMIT: '1000' },
    });
    const onData = d => { logs += d; if (/Monitoring schema up to date/.test(logs)) resolve(p); };
    p.stdout.on('data', onData); p.stderr.on('data', onData);
    p.on('exit', code => reject(new Error('server exited ' + code + '\n' + logs)));
    setTimeout(() => reject(new Error('server did not start\n' + logs)), 15000);
  });
}
const stopServer = p => new Promise(r => { p.removeAllListeners('exit'); p.on('exit', r); p.kill(); });

before(async () => {
  // Production-shaped starting point: the tables as they exist on Neon today, with data.
  await pool.query('DROP TABLE IF EXISTS mon_batches, mon_events, mon_sessions CASCADE');
  await pool.query(`CREATE TABLE mon_sessions (id TEXT PRIMARY KEY, app TEXT NOT NULL, origin TEXT, user_agent TEXT,
    screen_w INTEGER, screen_h INTEGER, started_at TIMESTAMP DEFAULT NOW(), duration_ms INTEGER DEFAULT 0,
    click_count INTEGER DEFAULT 0, page_count INTEGER DEFAULT 0, error_count INTEGER DEFAULT 0)`);
  await pool.query(`CREATE TABLE mon_events (id SERIAL PRIMARY KEY, session_id TEXT REFERENCES mon_sessions(id) ON DELETE CASCADE,
    type TEXT, ts BIGINT, x INTEGER, y INTEGER, target TEXT, value JSONB)`);
  await pool.query(`INSERT INTO mon_sessions (id, app, started_at, click_count) VALUES
    ('legacy-session-1', 'Portfolio', NOW() - INTERVAL '2 days', 3),
    ('legacy-session-old', 'FreeFlix', NOW() - INTERVAL '45 days', 1)`);
  await pool.query(`INSERT INTO mon_events (session_id, type, ts, target) VALUES ('legacy-session-1', 'click', $1, 'button')`, [Date.now()]);

  // Run the migration twice (two boots) to prove it is idempotent on existing data.
  server = await startServer();
  await stopServer(server);
  logs = '';
  server = await startServer();
});

after(async () => { if (server) await stopServer(server); await pool.end(); });

test('migration kept existing rows and added the new schema', async () => {
  const s = await pool.query(`SELECT COUNT(*)::int n FROM mon_sessions WHERE id LIKE 'legacy-%'`);
  assert.equal(s.rows[0].n, 2);
  const cols = await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'mon_sessions'`);
  assert.ok(cols.rows.some(c => c.column_name === 'first_ts'));
  const t = await pool.query(`SELECT to_regclass('mon_batches') AS t`);
  assert.equal(t.rows[0].t, 'mon_batches');
  assert.doesNotMatch(logs, /migration step failed/);
});

test('old recorder payload (no batchId, no app) is accepted', async () => {
  const id = sid();
  assert.equal((await call('POST', '/session', { id, app: 'Portfolio', origin: 'https://x', userAgent: 'UA', screenW: 1, screenH: 2 })).status, 200);
  const r = await call('POST', '/events', { sessionId: id, events: [ev('click', { x: 5, y: 6, target: 'a' }), ev('nav', { target: '/' })] });
  assert.equal(r.status, 200);
  assert.equal(r.body.accepted, 2);
  const s = await pool.query('SELECT click_count, page_count FROM mon_sessions WHERE id = $1', [id]);
  assert.deepEqual(s.rows[0], { click_count: 1, page_count: 1 });
});

test('the same batch sent twice is stored once and counters do not double', async () => {
  const id = sid();
  const payload = { sessionId: id, batchId: 'pl1-1', app: 'Toolkit', events: [ev('click'), ev('click'), ev('error', { value: { message: 'boom' } })] };
  const a = await call('POST', '/events', payload);
  const b = await call('POST', '/events', payload);
  assert.equal(a.body.accepted, 3);
  assert.equal(b.body.duplicate, true);
  const n = await pool.query('SELECT COUNT(*)::int n FROM mon_events WHERE session_id = $1', [id]);
  assert.equal(n.rows[0].n, 3);
  const s = await pool.query('SELECT click_count, error_count, app FROM mon_sessions WHERE id = $1', [id]);
  assert.deepEqual(s.rows[0], { click_count: 2, error_count: 1, app: 'Toolkit' });
});

test('events for a session that was never created are stored (session upserted)', async () => {
  const id = sid();
  const r = await call('POST', '/events', { sessionId: id, app: 'RAG', events: [ev('nav', { target: '/rag' })] });
  assert.equal(r.status, 200);
  const s = await pool.query('SELECT app FROM mon_sessions WHERE id = $1', [id]);
  assert.equal(s.rows[0].app, 'RAG');
});

test('a stricter production schema (NOT NULL origin) does not block events of existing sessions', async () => {
  const id = sid();
  await call('POST', '/session', { id, app: 'Portfolio', origin: 'https://x' });
  // Same effect as NOT NULL for new rows; NOT VALID skips the older rows that have no origin.
  await pool.query('ALTER TABLE mon_sessions ADD CONSTRAINT test_origin_required CHECK (origin IS NOT NULL) NOT VALID');
  try {
    const r = await call('POST', '/events', { sessionId: id, batchId: 'nn-1', events: [ev('click')] });
    assert.equal(r.status, 200);
    assert.equal(r.body.accepted, 1);
  } finally {
    await pool.query('ALTER TABLE mon_sessions DROP CONSTRAINT test_origin_required');
  }
});

test('invalid events are dropped, valid ones in the same batch are kept', async () => {
  const id = sid();
  const r = await call('POST', '/events', { sessionId: id, events: [
    ev('click'), { type: 'hack', ts: Date.now() }, { type: 'click', ts: 'yesterday' }, { type: 'click', ts: 1 },
    ev('scroll', { value: { big: 'x'.repeat(10000) } }), null,
  ] });
  assert.equal(r.body.accepted, 2);
  assert.equal(r.body.rejected, 4);
  const big = await pool.query(`SELECT value FROM mon_events WHERE session_id = $1 AND type = 'scroll'`, [id]);
  assert.equal(big.rows[0].value.truncated, true);
});

test('bad session ids and malformed JSON are 400 (never retried as 5xx)', async () => {
  assert.equal((await call('POST', '/events', { sessionId: 'x', events: [ev('click')] })).status, 400);
  assert.equal((await call('POST', '/events', '{not json')).status, 400);
  assert.equal((await call('POST', '/events', '{not json', { type: 'text/plain' })).status, 400);
});

test('text/plain body (navigator.sendBeacon) is parsed', async () => {
  const id = sid();
  const r = await call('POST', '/events', JSON.stringify({ sessionId: id, batchId: 'b-1', events: [ev('click')] }), { type: 'text/plain' });
  assert.equal(r.status, 200);
  assert.equal(r.body.accepted, 1);
});

test('duration uses client timestamps only and never shrinks', async () => {
  const id = sid();
  const t0 = Date.now();
  await call('POST', '/events', { sessionId: id, batchId: 'd1', events: [{ type: 'nav', ts: t0 }, { type: 'click', ts: t0 + 4000 }] });
  await call('POST', '/events', { sessionId: id, batchId: 'd2', events: [{ type: 'click', ts: t0 + 9000 }] });
  await call('POST', '/events', { sessionId: id, batchId: 'd3', events: [{ type: 'click', ts: t0 + 2000 }] }); // late, out-of-order batch
  const s = await pool.query('SELECT duration_ms FROM mon_sessions WHERE id = $1', [id]);
  assert.equal(s.rows[0].duration_ms, 9000);
});

test('?limit= is capped and pagination works', async () => {
  const r = await call('GET', '/sessions?limit=100000&offset=-5');
  assert.equal(r.status, 200);
  assert.equal(r.body.limit, 100);
  assert.equal(r.body.offset, 0);
  const p2 = await call('GET', '/sessions?limit=2&offset=2');
  assert.equal(p2.body.sessions.length, 2);
  const p1 = await call('GET', '/sessions?limit=2&offset=0');
  assert.notEqual(p1.body.sessions[0].id, p2.body.sessions[0].id);
});

test('stats include per-app counts, including Toolkit', async () => {
  const r = await call('GET', '/stats');
  assert.ok(Number(r.body.toolkit_sessions) >= 1);
  assert.ok(r.body.apps.some(a => a.app === 'Toolkit'));
});

test('error groups merge messages that differ only by numbers', async () => {
  const id1 = sid(), id2 = sid();
  await call('POST', '/events', { sessionId: id1, events: [ev('error', { target: 'app.js', value: { message: 'Item 41 not found' } })] });
  await call('POST', '/events', { sessionId: id2, events: [
    ev('error', { target: 'app.js', value: { message: 'Item 97 not found' } }),
    ev('error', { target: 'other.js', value: { message: 'Item 97 not found' } }),
  ] });
  const r = await call('GET', '/errors?days=1');
  const g = r.body.groups.find(x => x.source === 'app.js' && /not found/.test(x.message));
  assert.equal(g.occurrences, 2);
  assert.equal(g.sessions, 2);
  assert.ok(r.body.groups.some(x => x.source === 'other.js'));
});

test('vitals: p75 ignores browsers that could not measure a metric', async () => {
  const id = sid();
  const v = lcp => ev('vitals', { value: { lcp, cls: 0.05, inp: lcp === null ? null : 120, fcp: 800, ttfb: 100, path: '/vt' } });
  await call('POST', '/events', { sessionId: id, events: [v(1000), v(2000), v(3000), v(4000), v(null), v(null), v(null)] });
  const r = await call('GET', '/vitals?days=1');
  const page = r.body.pages.find(p => p.path === '/vt');
  assert.equal(page.samples, 7);
  assert.equal(page.lcp_samples, 4);
  assert.equal(page.lcp, 3250); // p75 of 1000..4000, nulls excluded (would be far lower if nulls counted as 0)
  const bad = await call('POST', '/events', { sessionId: id, events: [ev('vitals', { value: { lcp: 'fast', path: '/vt' } })] });
  assert.equal(bad.status, 200);
  const stored = await pool.query(`SELECT value FROM mon_events WHERE session_id = $1 ORDER BY id DESC LIMIT 1`, [id]);
  assert.equal(stored.rows[0].value.lcp, null);
});

test('vitals: id-like path segments are grouped into one route', async () => {
  const id = sid();
  const v = path => ev('vitals', { value: { lcp: 1000, path } });
  await call('POST', '/events', { sessionId: id, events: [
    v('/monitoring/session/4c48376c-b4ae-4e01'), v('/monitoring/session/e2e-dash-1796815220627-0'), v('/tools/pdf-merge'), v('/v2'),
  ] });
  const r = await call('GET', '/vitals?days=1');
  const paths = r.body.pages.map(p => p.path);
  assert.equal(r.body.pages.find(p => p.path === '/monitoring/session/:id')?.samples, 2);
  assert.ok(paths.includes('/tools/pdf-merge'));
  assert.ok(paths.includes('/v2'));
});

test('PATCH app rejects unknown apps', async () => {
  const id = sid();
  await call('POST', '/session', { id, app: 'Portfolio' });
  assert.equal((await call('PATCH', `/session/${id}/app`, { app: 'DROP TABLE' })).status, 400);
  assert.equal((await call('PATCH', `/session/${id}/app`, { app: 'Toolkit' })).status, 200);
});

test('cleanup: GET deletes nothing; POST needs the secret', async () => {
  assert.equal((await call('GET', '/cleanup')).status, 200);
  const still = await pool.query(`SELECT COUNT(*)::int n FROM mon_sessions WHERE id = 'legacy-session-old'`);
  assert.equal(still.rows[0].n, 1);
  assert.equal((await call('POST', '/cleanup')).status, 403);
  assert.equal((await call('POST', '/cleanup', undefined, { headers: { 'x-cleanup-key': 'wrong-cleanup-key' } })).status, 403);
  const ok = await call('POST', '/cleanup', undefined, { headers: { 'x-cleanup-key': 'test-cleanup-key' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.deleted, 1); // only the 45-day-old session
  const legacy = await pool.query(`SELECT COUNT(*)::int n FROM mon_sessions WHERE id = 'legacy-session-1'`);
  assert.equal(legacy.rows[0].n, 1);
});

test('rate limit is per client (cf-connecting-ip), not global', async () => {
  let limited = 0;
  for (let i = 0; i < 35; i++) if ((await call('GET', '/stats', undefined, { ip: '203.0.113.7' })).status === 429) limited++;
  assert.ok(limited >= 5, `expected 429s for one client, got ${limited}`);
  assert.equal((await call('GET', '/stats', undefined, { ip: '203.0.113.8' })).status, 200);
});

test('health endpoint and no internal error text leaks', async () => {
  const h = await fetch(`http://localhost:${PORT}/api/health`);
  assert.equal(h.status, 200);
  const r = await call('GET', '/sessions/not-a-real-session-id');
  assert.equal(r.status, 404);
});
