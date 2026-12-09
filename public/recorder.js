(function () {
  'use strict';

  // Guard against the script being included twice on one page.
  if (window.__monRecorder) return;
  window.__monRecorder = true;

  const API_BASE = window.location.hostname === 'localhost'
    ? 'http://localhost:3000/api/monitoring'
    : 'https://api.shivamsingh.website/api/monitoring';

  const FLUSH_INTERVAL = 5000;
  const MAX_TARGET_LEN = 100;
  const BATCH_SIZE = 100;            // events per request
  const MAX_QUEUED = 1000;           // offline buffer cap
  const BEACON_MAX_BYTES = 60000;    // browsers cap keepalive/beacon bodies at 64 KB
  const BACKOFF_MAX = 60000;
  const SESSION_IDLE_MS = 30 * 60 * 1000;
  const MAX_SAME_ERROR = 5;          // per message, per page load
  const SS_SESSION = '__mon_session';
  const SS_STASH = '__mon_unsent';

  const pageId = Math.random().toString(36).slice(2, 8); // makes batch ids unique across reloads
  let batchSeq = 0;
  let queue = [];          // events not yet in a batch
  let pending = [];        // batches built but not yet confirmed by the server
  let inFlight = false;
  let failures = 0;
  let nextAttemptAt = 0;
  let dropped = 0;
  let currentApp = getApp();
  let sessionCreated = false;
  const sessionId = loadSessionId();

  function now() { return Date.now(); }

  function generateId() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }

  // ── Session continuity: same tab, reloaded within 30 min idle → same session ──
  function ssGet(key) { try { return JSON.parse(sessionStorage.getItem(key)); } catch (e) { return null; } }
  function ssSet(key, v) { try { v === null ? sessionStorage.removeItem(key) : sessionStorage.setItem(key, JSON.stringify(v)); } catch (e) {} }
  function loadSessionId() {
    const s = ssGet(SS_SESSION);
    const id = s && typeof s.id === 'string' && now() - s.last < SESSION_IDLE_MS ? s.id : generateId();
    ssSet(SS_SESSION, { id, last: now() });
    return id;
  }
  function touchSession() { ssSet(SS_SESSION, { id: sessionId, last: now() }); }

  function getApp() {
    const path = window.location.pathname;
    if (path.startsWith('/freeflix'))   return 'FreeFlix';
    if (path.startsWith('/rag'))        return 'RAG';
    if (path.startsWith('/monitoring')) return 'Monitoring';
    if (path.startsWith('/tools'))      return 'Toolkit';
    return 'Portfolio';
  }

  function sanitizeTarget(el) {
    if (!el) return null;
    const tag  = el.tagName?.toLowerCase() || '';
    const id   = el.id ? `#${el.id}` : '';
    const cls  = el.className && typeof el.className === 'string'
      ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.')
      : '';
    // Pages can opt out of text capture with a data-rec-mask attribute on any
    // ancestor (used by the /tools pages, where text may be the user's own data).
    const masked = typeof el.closest === 'function' && el.closest('[data-rec-mask]');
    const text = masked ? '' : (el.innerText?.trim().slice(0, 30) || '');
    return `${tag}${id}${cls}${text ? `[${text}]` : ''}`.slice(0, MAX_TARGET_LEN);
  }

  // ── Buffer ──
  // When the buffer is full, drop low-value events (dom, scroll) before
  // clicks/navigations, and never drop errors or vitals while others remain.
  const pendingCount = () => pending.reduce((n, b) => n + b.events.length, 0);
  function enforceCap() {
    const total = () => queue.length + pendingCount();
    for (const types of [['dom'], ['scroll'], ['click', 'nav']]) {
      while (total() > MAX_QUEUED) {
        const i = queue.findIndex(e => types.includes(e.type));
        if (i < 0) break;
        queue.splice(i, 1); dropped++;
      }
    }
    while (total() > MAX_QUEUED && pending.length) { // oldest unsent batch goes last
      dropped += pending.shift().events.length;
    }
    while (total() > MAX_QUEUED) { queue.shift(); dropped++; }
  }

  function push(event) {
    queue.push({ ...event, ts: now() });
    if (queue.length + pendingCount() > MAX_QUEUED) enforceCap();
  }

  // Batches are cut only when about to be sent, so while the server is unreachable
  // events wait in `queue`, where the cap can drop the least useful ones first.
  function makeBatch() {
    if (dropped) { // tell the dashboard that data was lost while offline
      queue.push({ type: 'error', ts: now(), target: 'recorder',
        value: { message: `Recorder dropped ${dropped} events (offline buffer full)` } });
      dropped = 0;
    }
    if (!queue.length) return false;
    pending.push({ sessionId, app: currentApp, batchId: `${pageId}-${++batchSeq}`, events: queue.splice(0, BATCH_SIZE) });
    return true;
  }

  // ── Sending ──
  async function flush() {
    if (inFlight || now() < nextAttemptAt) return;
    if (!pending.length && !makeBatch()) return;
    inFlight = true;
    const batch = pending[0];
    let retry = false;
    try {
      const res = await fetch(`${API_BASE}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(batch),
        keepalive: JSON.stringify(batch).length < BEACON_MAX_BYTES,
      });
      // 5xx (incl. a cold-starting server) and 429 are temporary; other 4xx never succeed on retry.
      retry = res.status >= 500 || res.status === 429;
    } catch (err) {
      retry = true; // offline / DNS / CORS / server asleep
    }
    if (retry) {
      failures++;
      nextAttemptAt = now() + Math.min(BACKOFF_MAX, FLUSH_INTERVAL * 2 ** (failures - 1));
    } else {
      if (pending[0] === batch) pending.shift();
      failures = 0;
      nextAttemptAt = 0;
      touchSession();
    }
    inFlight = false;
    if (!retry && pending.length) flush(); // drain the backlog after recovering
  }

  // On page close fetch may be cancelled, so use sendBeacon (text/plain needs no CORS preflight).
  // A batch already sent by fetch may be sent again here; the server drops the duplicate by batchId.
  function flushOnHide() {
    reportVitals();
    while (makeBatch()) { /* send everything now */ }
    const unsent = [];
    for (const batch of pending) {
      for (const part of splitForBeacon(batch)) {
        const body = JSON.stringify(part);
        const ok = navigator.sendBeacon && navigator.sendBeacon(`${API_BASE}/events`, new Blob([body], { type: 'text/plain' }));
        if (!ok) unsent.push(part);
      }
    }
    pending = [];
    // Anything the browser refused is kept for the next page load in this tab
    // (appended: a tab can be hidden several times before it is closed).
    if (unsent.length) ssSet(SS_STASH, [...(ssGet(SS_STASH) || []), ...unsent].slice(-10));
    touchSession();
  }

  function splitForBeacon(batch) {
    if (JSON.stringify(batch).length <= BEACON_MAX_BYTES || batch.events.length <= 1) return [batch];
    const half = Math.ceil(batch.events.length / 2);
    return [
      ...splitForBeacon({ ...batch, batchId: batch.batchId + 'a', events: batch.events.slice(0, half) }),
      ...splitForBeacon({ ...batch, batchId: batch.batchId + 'b', events: batch.events.slice(half) }),
    ];
  }

  function restoreStash() {
    const stash = ssGet(SS_STASH);
    ssSet(SS_STASH, null);
    if (Array.isArray(stash)) pending.push(...stash.filter(b => b && b.sessionId && b.batchId && Array.isArray(b.events)));
  }

  async function initSession() {
    try {
      const res = await fetch(`${API_BASE}/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: sessionId, app: currentApp,
          origin: window.location.origin,
          userAgent: navigator.userAgent,
          screenW: window.screen.width,
          screenH: window.screen.height,
        })
      });
      sessionCreated = res.ok;
    } catch (err) {
      // Not fatal: the events endpoint creates the session if this never succeeds.
    }
  }

  // Update session app in backend when user navigates to a different section
  async function updateSessionApp(newApp) {
    if (!sessionCreated || newApp === currentApp) return;
    try {
      await fetch(`${API_BASE}/session/${sessionId}/app`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app: newApp })
      });
    } catch (err) {}
  }

  // ── Capture ──
  function captureClicks() {
    document.addEventListener('click', e => {
      push({ type: 'click', x: Math.round(e.clientX), y: Math.round(e.clientY),
        target: sanitizeTarget(e.target) });
    }, { passive: true, capture: true });
  }

  function captureScroll() {
    let lastScroll = 0;
    document.addEventListener('scroll', () => {
      const t = now();
      if (t - lastScroll < 500) return;
      lastScroll = t;
      push({ type: 'scroll', value: {
        scrollY: Math.round(window.scrollY),
        depth: Math.round((window.scrollY / (document.body.scrollHeight - window.innerHeight || 1)) * 100) || 0
      }});
    }, { passive: true });
  }

  function captureNavigation() {
    let lastPath = null;
    function recordNav() {
      const newApp = getApp();
      if (newApp !== currentApp) {
        updateSessionApp(newApp);
        currentApp = newApp;
      }
      const path = window.location.pathname;
      if (path === lastPath) return; // replaceState for query/hash changes is not a new page
      lastPath = path;
      push({ type: 'nav', target: path,
        value: { app: currentApp, href: window.location.href } });
    }

    const origPush = history.pushState.bind(history);
    history.pushState = function (...args) { origPush(...args); recordNav(); };

    const origReplace = history.replaceState.bind(history);
    history.replaceState = function (...args) { origReplace(...args); recordNav(); };

    window.addEventListener('popstate', recordNav);
    recordNav();
  }

  function captureErrors() {
    const seen = new Map();
    function pushError(target, value) {
      const key = target + '|' + value.message;
      const n = (seen.get(key) || 0) + 1;
      seen.set(key, n);
      if (n <= MAX_SAME_ERROR) push({ type: 'error', target, value }); // an error in a loop must not flood the buffer
    }
    window.addEventListener('error', e => {
      if (!e.message && e.target && e.target !== window) return; // resource load errors carry no message
      pushError(e.filename || 'unknown', { message: e.message?.slice(0, 200), line: e.lineno, col: e.colno,
        stack: e.error?.stack?.slice(0, 500) });
    });
    window.addEventListener('unhandledrejection', e => {
      const r = e.reason;
      pushError('unhandledrejection', { message: String(r && r.message ? r.message : r).slice(0, 200),
        stack: r && r.stack ? String(r.stack).slice(0, 500) : undefined });
    });
  }

  function captureMutations() {
    // Coalesce DOM changes into at most one event per 2 s; an Angular SPA mutates constantly.
    let count = 0, timer = null;
    const observer = new MutationObserver(mutations => {
      count += mutations.filter(m => m.addedNodes.length > 0 || m.removedNodes.length > 0).length;
      if (!count || timer) return;
      timer = setTimeout(() => { push({ type: 'dom', value: { mutations: count } }); count = 0; timer = null; }, 2000);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // ── Web Vitals (measured once per full page load, for the landing path) ──
  // Approximations of the official definitions, without a library:
  //  • LCP: last largest-contentful-paint entry (the browser stops emitting them after the first input).
  //  • CLS: largest session window of layout shifts (gaps < 1 s, window ≤ 5 s), ignoring shifts after input.
  //  • INP: longest interaction (event-timing entries grouped by interactionId). The official metric uses
  //    the 98th percentile when a page has 50+ interactions; worst-case is a close, slightly stricter stand-in.
  // A metric the browser cannot measure is sent as null, never 0, so it doesn't flatter the averages.
  const vitals = { lcp: null, cls: null, inp: null, fcp: null, ttfb: null, load: null, path: window.location.pathname };
  let vitalsSent = false;

  function observe(type, cb, opts) {
    try {
      if (!(PerformanceObserver.supportedEntryTypes || []).includes(type)) return false;
      new PerformanceObserver(list => list.getEntries().forEach(cb)).observe({ type, buffered: true, ...opts });
      return true;
    } catch (e) { return false; }
  }

  function captureVitals() {
    if (typeof PerformanceObserver === 'undefined') return;
    observe('largest-contentful-paint', e => { vitals.lcp = Math.round(e.startTime); });
    observe('paint', e => { if (e.name === 'first-contentful-paint') vitals.fcp = Math.round(e.startTime); });

    let win = 0, winStart = 0, winLast = 0;
    if (observe('layout-shift', e => {
      if (e.hadRecentInput) return;
      if (win && e.startTime - winLast < 1000 && e.startTime - winStart < 5000) { win += e.value; }
      else { win = e.value; winStart = e.startTime; }
      winLast = e.startTime;
      vitals.cls = Math.round(Math.max(vitals.cls || 0, win) * 10000) / 10000;
    })) vitals.cls = 0;

    observe('event', e => {
      if (e.interactionId) vitals.inp = Math.max(vitals.inp || 0, Math.round(e.duration));
    }, { durationThreshold: 16 });

    const readNav = () => {
      const nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
      if (!nav) return;
      if (nav.responseStart > 0) vitals.ttfb = Math.round(nav.responseStart);
      if (nav.loadEventEnd > 0) vitals.load = Math.round(nav.loadEventEnd);
    };
    if (document.readyState === 'complete') readNav();
    else window.addEventListener('load', () => setTimeout(readNav, 0));
  }

  function reportVitals() {
    if (vitalsSent) return;
    vitalsSent = true;
    if (Object.keys(vitals).some(k => k !== 'path' && vitals[k] !== null)) push({ type: 'vitals', value: { ...vitals } });
  }

  function capturePageHide() {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushOnHide();
    });
    window.addEventListener('pagehide', flushOnHide);
  }

  function start() {
    // Capture right away; the session is created in parallel (or by the first event batch).
    restoreStash();
    initSession();
    captureClicks();
    captureScroll();
    captureNavigation();
    captureErrors();
    captureMutations();
    captureVitals();
    capturePageHide();
    setInterval(flush, FLUSH_INTERVAL);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
