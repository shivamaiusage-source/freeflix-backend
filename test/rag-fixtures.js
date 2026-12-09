/* Shared by test/rag.test.js and the frontend's e2e/rag.e2e.cjs:
   a fake Gemini API, a pgvector stand-in for a plain local Postgres, and a tiny PDF writer. */
const http = require('node:http');

/** Drops and recreates rag_* tables (prod-shaped) with a text-based "vector" type and a cosine "<=>". */
async function createRagSchema(pool) {
  await pool.query('DROP TABLE IF EXISTS rag_chunks, rag_documents CASCADE');
  await pool.query('DROP OPERATOR IF EXISTS <=> (text, text)');
  await pool.query('DROP FUNCTION IF EXISTS test_cosine_distance(text, text)');
  await pool.query('DROP DOMAIN IF EXISTS vector CASCADE');
  await pool.query('CREATE DOMAIN vector AS text');
  await pool.query(`CREATE FUNCTION test_cosine_distance(a text, b text) RETURNS float8 AS $$
    SELECT 1 - SUM(x * y) / NULLIF(SQRT(SUM(x * x)) * SQRT(SUM(y * y)), 0)
    FROM unnest(string_to_array(trim(both '[]' from a), ',')::float8[],
                string_to_array(trim(both '[]' from b), ',')::float8[]) AS t(x, y)
  $$ LANGUAGE sql IMMUTABLE`);
  await pool.query('CREATE OPERATOR <=> (LEFTARG = text, RIGHTARG = text, FUNCTION = test_cosine_distance)');
  await pool.query(`CREATE TABLE rag_documents (id SERIAL PRIMARY KEY, session_id TEXT NOT NULL, filename TEXT,
    page_count INTEGER, created_at TIMESTAMP DEFAULT NOW())`);
  await pool.query(`CREATE TABLE rag_chunks (id SERIAL PRIMARY KEY, document_id INTEGER REFERENCES rag_documents(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL, content TEXT, embedding vector, page_number INTEGER)`);
}

const DIMS = 32;
/** Bag-of-words hashing: texts that share words get similar vectors. */
function embed(text) {
  const v = new Array(DIMS).fill(0);
  for (const w of text.toLowerCase().match(/[a-z]+/g) || []) {
    let h = 0; for (const c of w) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    v[h % DIMS] += 1;
  }
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map(x => x / n);
}

/**
 * Fake Gemini. state.behaviour[model] = 'ok' | '429' | '500' | 'hang' | 'nosys' | 'badkey' | 'breakmid'.
 * state.answer(model, body) → answer text; state.stepMs = delay between streamed pieces; state.pieces = pieces count.
 * Every generate call is recorded in state.calls ({ model, stream, body, key, aborted }).
 */
function startFakeGemini(state) {
  state.behaviour = state.behaviour || {};
  state.calls = state.calls || [];
  state.answer = state.answer || ((model, body) => `Answer from ${model} (turns: ${body.contents.length})`);
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', d => raw += d);
    req.on('end', async () => {
      const url = new URL(req.url, 'http://x');
      const body = raw ? JSON.parse(raw) : {};
      const key = url.searchParams.get('key');
      if (url.pathname.endsWith(':embedContent')) {
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify({ embedding: { values: embed(body.content.parts[0].text) } }));
      }
      const m = url.pathname.match(/models\/([^:]+):(generateContent|streamGenerateContent)/);
      if (!m) { res.writeHead(404); return res.end(); }
      const model = m[1], stream = m[2] === 'streamGenerateContent';
      const call = { model, stream, body, key, aborted: false };
      state.calls.push(call);
      res.on('close', () => { if (!res.writableEnded) call.aborted = true; });
      const mode = state.behaviour[model] || 'ok';
      const fail = (status, message) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: status, message } })); };
      if (mode === '429') return fail(429, 'RESOURCE_EXHAUSTED: quota exceeded');
      if (mode === '500') return fail(500, 'internal');
      if (mode === 'badkey') return fail(400, 'API key not valid. Please pass a valid API key.');
      if (mode === 'nosys' && body.systemInstruction) return fail(400, 'Developer instruction is not enabled for this model');
      if (mode === 'hang') return;
      const text = state.answer(model, body);
      if (!stream) {
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'thinking...', thought: true }, { text }] } }] }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const n = state.pieces || 3, size = Math.ceil(text.length / n);
      for (let i = 0; i < n && !call.aborted; i++) {
        const piece = text.slice(i * size, (i + 1) * size);
        res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: piece }] } }] })}\r\n\r\n`);
        if (mode === 'breakmid') { await new Promise(r => setTimeout(r, 50)); return res.destroy(); }
        await new Promise(r => setTimeout(r, state.stepMs ?? 30));
      }
      res.end();
    });
  });
  return new Promise(r => server.listen(0, () => r({ server, port: server.address().port })));
}

/** Minimal valid PDF, one text line per page. */
function makePdf(pages) {
  const objs = [];
  const add = s => { objs.push(s); return objs.length; };
  const catalog = add(null), pagesObj = add(null), font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const kids = [];
  for (const text of pages) {
    const esc = text.replace(/[\\()]/g, c => '\\' + c);
    const stream = `BT /F1 6 Tf 20 700 Td (${esc}) Tj ET`;
    const content = add(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`));
  }
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map(k => k + ' 0 R').join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n';
  const offsets = objs.map((o, i) => { const off = Buffer.byteLength(out); out += `${i + 1} 0 obj\n${o}\nendobj\n`; return off; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

/** n words on one topic, with a recurring shared word. */
const words = (topic, n) => Array.from({ length: n }, (_, i) => `${topic}${i % 7 === 0 ? ' detail' : ''}`).join(' ');

module.exports = { createRagSchema, startFakeGemini, makePdf, words, embed };
