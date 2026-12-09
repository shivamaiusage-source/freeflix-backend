/* Input validation for the public ingest endpoints. Bad events are dropped
   individually: one malformed event never costs the rest of its batch. */

const APPS = ['Portfolio', 'FreeFlix', 'RAG', 'Monitoring', 'Toolkit', 'Unknown'];
const TYPES = new Set(['click', 'scroll', 'nav', 'error', 'dom', 'vitals']);
const VITAL_KEYS = ['lcp', 'cls', 'inp', 'fcp', 'ttfb', 'load'];

const MAX_EVENTS = 500;
const MAX_VALUE_JSON = 4000;
const MIN_TS = Date.UTC(2020, 0, 1);

const isSessionId = v => typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(v);
const isBatchId = v => typeof v === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(v);
const str = (v, max) => (typeof v === 'string' && v.length ? v.slice(0, max) : null);
const coord = v => (Number.isFinite(v) && v >= 0 && v <= 100000 ? Math.round(v) : null);
const app = v => (APPS.includes(v) ? v : null);

/** Accepts both a JSON body and a text/plain body (navigator.sendBeacon). */
function parseBody(body) {
  if (typeof body === 'string') {
    try { return JSON.parse(body); } catch { return null; }
  }
  return body && typeof body === 'object' ? body : null;
}

function cleanVitals(v) {
  const out = {};
  for (const k of VITAL_KEYS) {
    // null = the browser couldn't measure it; never coerce to 0
    out[k] = Number.isFinite(v[k]) && v[k] >= 0 && v[k] < 1e6 ? v[k] : null;
  }
  out.path = str(v.path, 200) || '/';
  return out;
}

function cleanValue(type, v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) return null;
  if (type === 'vitals') return cleanVitals(v);
  const json = JSON.stringify(v);
  return json.length <= MAX_VALUE_JSON ? v : { truncated: true, size: json.length };
}

function cleanEvent(e, now) {
  if (!e || typeof e !== 'object' || !TYPES.has(e.type)) return null;
  if (!Number.isFinite(e.ts) || e.ts < MIN_TS || e.ts > now + 86400000) return null;
  if (e.type === 'vitals' && (!e.value || typeof e.value !== 'object')) return null;
  return {
    type: e.type,
    ts: Math.round(e.ts),
    x: coord(e.x),
    y: coord(e.y),
    target: str(e.target, 200),
    value: cleanValue(e.type, e.value),
  };
}

/** Returns { sessionId, batchId, app, events, rejected } or { error }. */
function validateEventsPayload(body, now = Date.now()) {
  const p = parseBody(body);
  if (!p) return { error: 'body must be JSON' };
  if (!isSessionId(p.sessionId)) return { error: 'invalid sessionId' };
  const raw = Array.isArray(p.events) ? p.events : [];
  const events = [];
  let rejected = Math.max(0, raw.length - MAX_EVENTS);
  for (const e of raw.slice(0, MAX_EVENTS)) {
    const c = cleanEvent(e, now);
    if (c) events.push(c); else rejected++;
  }
  return {
    sessionId: p.sessionId,
    batchId: isBatchId(p.batchId) ? p.batchId : null, // old recorders send no batch id
    app: app(p.app),
    events,
    rejected,
  };
}

function validateSessionPayload(body) {
  const p = parseBody(body);
  if (!p || !isSessionId(p.id)) return { error: 'invalid id' };
  const sw = Number.isFinite(p.screenW) ? Math.round(p.screenW) : null;
  const sh = Number.isFinite(p.screenH) ? Math.round(p.screenH) : null;
  return {
    id: p.id,
    app: app(p.app) || 'Unknown',
    origin: str(p.origin, 200),
    userAgent: str(p.userAgent, 400),
    screenW: sw !== null && sw >= 0 && sw < 100000 ? sw : null,
    screenH: sh !== null && sh >= 0 && sh < 100000 ? sh : null,
  };
}

/** Clamp a query-string integer into [min, max]. */
function intParam(v, def, min, max) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}

module.exports = { APPS, validateEventsPayload, validateSessionPayload, intParam, parseBody };
