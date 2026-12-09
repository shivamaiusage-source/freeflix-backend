/* Gemini/Gemma model chain with automatic fallback.

   - A model that is rate limited (or failing server-side) is put on a cooldown and
     skipped until it expires. Every request starts from the first model that is not
     cooling down, so the chain returns to the primary model on its own.
   - Every upstream call has a timeout.
   - Streaming falls back to the next model only before the first token was sent;
     after that an error ends the answer (text already shown can't be taken back). */

const GEMINI_BASE = process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const COOLDOWN_MS = Number(process.env.RAG_MODEL_COOLDOWN_MS) || 60 * 1000;
const TIMEOUT_MS = Number(process.env.RAG_MODEL_TIMEOUT_MS) || 30 * 1000;

const MODEL_CHAIN = [
  { id: 'models/gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash Lite', rpd: 500  },
  { id: 'models/gemma-4-31b-it',        name: 'Gemma 4 31B',           rpd: 1500 },
  { id: 'models/gemma-4-26b-a4b-it',    name: 'Gemma 4 26B',           rpd: 1500 },
  { id: 'models/gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite', rpd: 20   },
  { id: 'models/gemini-3.5-flash',      name: 'Gemini 3.5 Flash',      rpd: 20   },
];

const cooldownUntil = new Map();        // model id → timestamp
const noSystemInstruction = new Set();  // models that rejected systemInstruction: prompt is folded into the first turn

class ModelError extends Error {
  constructor(message, { retryable = true, rateLimited = false, status = 0 } = {}) {
    super(message);
    this.retryable = retryable;
    this.rateLimited = rateLimited;
    this.status = status;
  }
}

const isSystemUnsupported = err => err.status === 400 && /instruction|system/i.test(err.message);

function availableModels() {
  const now = Date.now();
  const ready = MODEL_CHAIN.filter(m => !(cooldownUntil.get(m.id) > now));
  return ready.length ? ready : MODEL_CHAIN; // all cooling down: still try rather than refuse
}

function getCurrentModel() { return availableModels()[0]; }

function resetModelChain() { cooldownUntil.clear(); }

/** history: [{ role: 'user' | 'assistant', content }] oldest first; question: the new user turn. */
function buildBody(model, systemPrompt, history, question) {
  const contents = [...history, { role: 'user', content: question }].map(t => ({
    role: t.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: t.content }],
  }));
  const body = { contents, generationConfig: { temperature: 0.6, maxOutputTokens: 1500 } };
  if (noSystemInstruction.has(model.id)) {
    contents[0].parts[0].text = `${systemPrompt}\n\n---\n\n${contents[0].parts[0].text}`;
  } else {
    body.systemInstruction = { parts: [{ text: systemPrompt }] };
  }
  return body;
}

function classify(status, error) {
  const msg = (error && error.message) || `HTTP ${status}`;
  const rateLimited = status === 429 || /RESOURCE_EXHAUSTED|quota|rate.?limit|high demand|overloaded/i.test(msg);
  // Other 4xx (bad request, prompt too long, invalid key) won't be fixed by another model.
  return new ModelError(msg, { status, rateLimited, retryable: rateLimited || status >= 500 || status === 0 });
}

/** Text of a response chunk, skipping "thought" parts some models return. */
function candidateText(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts.filter(p => !p.thought && typeof p.text === 'string').map(p => p.text).join('');
}

// Aborts on the caller's signal or after TIMEOUT_MS (no AbortSignal.any: works on older Node too).
// For a stream, the timeout covers the whole answer, so a stalled stream also ends.
function deadline(signal) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, TIMEOUT_MS);
  const onAbort = () => ctrl.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  return {
    signal: ctrl.signal,
    timedOut: () => timedOut,
    clear: () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); },
  };
}

async function callModel(model, body, { stream, signal, limit }) {
  const method = stream ? 'streamGenerateContent?alt=sse&' : 'generateContent?';
  let res;
  try {
    res = await fetch(`${GEMINI_BASE}/v1beta/${model.id}:${method}key=${GEMINI_API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: limit.signal,
    });
  } catch (err) {
    if (signal?.aborted) throw err; // the visitor left or pressed Stop: don't fall back
    throw new ModelError(limit.timedOut() ? `${model.name} timed out` : `${model.name} unreachable: ${err.message}`);
  }
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw classify(res.status, data?.error);
  }
  return { res };
}

/** Runs attempt(model, switched) over the available chain until one succeeds. */
async function withFallback(attempt, signal) {
  const chain = availableModels();
  const folded = new Set();
  let lastError;
  for (let i = 0; i < chain.length; i++) {
    const model = chain[i];
    try {
      return await attempt(model, model.id !== MODEL_CHAIN[0].id);
    } catch (err) {
      if (signal?.aborted) throw err;
      lastError = err;
      if (isSystemUnsupported(err) && !folded.has(model.id)) {
        folded.add(model.id);
        noSystemInstruction.add(model.id);
        i--; // retry the same model with the instructions folded into the prompt
        continue;
      }
      if (err.rateLimited || err.status >= 500 || err.status === 0) {
        cooldownUntil.set(model.id, Date.now() + COOLDOWN_MS);
      }
      if (err.retryable === false) throw err;
      console.log(`⚠️ ${model.name} failed (${err.message}) → ${chain[i + 1] ? 'trying ' + chain[i + 1].name : 'no models left'}`);
    }
  }
  const e = new ModelError(`All models failed. Last error: ${lastError?.message}`, { retryable: false, rateLimited: !!lastError?.rateLimited });
  e.exhausted = true;
  throw e;
}

/** Whole answer at once. */
async function generateWithFallback(systemPrompt, question, history = []) {
  return withFallback(async (model, switched) => {
    const limit = deadline();
    try {
      const { res } = await callModel(model, buildBody(model, systemPrompt, history, question), { stream: false, limit });
      let data;
      try { data = await res.json(); }
      catch (err) { throw new ModelError(limit.timedOut() ? `${model.name} timed out` : `${model.name} bad response: ${err.message}`); }
      const text = candidateText(data);
      if (!text) throw new ModelError(`${model.name} returned no text (${data?.candidates?.[0]?.finishReason || data?.promptFeedback?.blockReason || 'empty'})`);
      return { text, model: model.name, modelId: model.id, switched };
    } finally { limit.clear(); }
  });
}

/** Streamed answer: onStart(model, switched) once before the first text, then onDelta(text) per chunk. */
async function streamWithFallback(systemPrompt, question, history, { onStart, onDelta, signal }) {
  return withFallback(async (model, switched) => {
    const limit = deadline(signal);
    try { return await streamOne(model, switched, limit); } finally { limit.clear(); }
  }, signal);

  async function streamOne(model, switched, limit) {
    const { res } = await callModel(model, buildBody(model, systemPrompt, history, question), { stream: true, signal, limit });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '', full = '', started = false;
    const handleLine = line => {
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      let data;
      try { data = JSON.parse(payload); } catch { return; }
      if (data.error) throw classify(data.error.code || 500, data.error);
      const text = candidateText(data);
      if (!text) return;
      if (!started) { started = true; onStart(model, switched); }
      full += text;
      onDelta(text);
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          handleLine(buffer.slice(0, nl).trim());
          buffer = buffer.slice(nl + 1);
        }
      }
      handleLine(buffer.trim());
    } catch (err) {
      if (signal?.aborted) throw err;
      const e = err instanceof ModelError ? err
        : new ModelError(limit.timedOut() ? `${model.name} timed out` : `${model.name} stream failed: ${err.message}`);
      if (started) { e.retryable = false; e.partial = true; } // text already sent: no fallback
      throw e;
    }
    if (!started) throw new ModelError(`${model.name} returned no text`);
    return { text: full, model: model.name, modelId: model.id, switched };
  }
}

module.exports = { generateWithFallback, streamWithFallback, getCurrentModel, resetModelChain, MODEL_CHAIN, ModelError };
