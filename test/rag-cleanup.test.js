/* RAG cleanup endpoint tests. No database needed: the db pool is stubbed,
   so nothing is ever deleted.   npm run test:rag-cleanup */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');

const queries = [];
const dbPath = require.resolve(path.resolve(__dirname, '../src/config/db'));
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: { query: async (sql) => { queries.push(sql); return { rowCount: 2, rows: [] }; } },
};

process.env.RAG_CLEANUP_KEY = 'test-rag-key';
const ragRoutes = require('../src/rag/routes/rag.routes');

let server, base;
before(async () => {
  const app = express();
  app.use('/api/rag', ragRoutes);
  await new Promise(r => { server = app.listen(0, r); });
  base = `http://localhost:${server.address().port}/api/rag/cleanup`;
});
after(() => server.close());

const call = (method, headers = {}) =>
  fetch(base, { method, headers }).then(async r => ({ status: r.status, body: await r.json() }));

test('GET answers 200 and deletes nothing', async () => {
  queries.length = 0;
  const r = await call('GET');
  assert.equal(r.status, 200);
  assert.equal(queries.length, 0);
});

test('POST without or with a wrong key is 403 and deletes nothing', async () => {
  queries.length = 0;
  assert.equal((await call('POST')).status, 403);
  assert.equal((await call('POST', { 'x-cleanup-key': 'wrong-key-123' })).status, 403);
  assert.equal((await call('POST', { 'x-cleanup-key': 'x' })).status, 403);
  assert.equal(queries.length, 0);
});

test('POST with the right key deletes old documents', async () => {
  queries.length = 0;
  const r = await call('POST', { 'x-cleanup-key': 'test-rag-key' });
  assert.equal(r.status, 200);
  assert.equal(r.body.deleted, 2);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /DELETE FROM rag_documents WHERE created_at < NOW\(\) - INTERVAL '24 hours'/);
});

test('POST is refused when RAG_CLEANUP_KEY is not set', async () => {
  queries.length = 0;
  const saved = process.env.RAG_CLEANUP_KEY;
  delete process.env.RAG_CLEANUP_KEY;
  try {
    assert.equal((await call('POST', { 'x-cleanup-key': '' })).status, 403);
    assert.equal(queries.length, 0);
  } finally { process.env.RAG_CLEANUP_KEY = saved; }
});
