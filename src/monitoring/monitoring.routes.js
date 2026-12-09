const express = require('express');
const rateLimit = require('express-rate-limit');
const c = require('./monitoring.controller');

const router = express.Router();

/* Rate limits. The app runs behind Cloudflare and Render's proxy, so req.ip is
   a proxy address shared by every visitor. Key on Cloudflare's client-IP header
   instead (falling back to req.ip), with generous limits: a mis-keyed limiter
   would otherwise throttle all visitors together. */
const clientKey = req => req.get('cf-connecting-ip') || req.ip;
const limiter = limit => rateLimit({
  windowMs: 60 * 1000,
  limit,
  keyGenerator: clientKey,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  message: { error: 'Too many requests' },
});
const ingestLimit = limiter(Number(process.env.MON_INGEST_LIMIT) || 300); // recorder: ~12 flushes/min per tab, plus retries
const readLimit = limiter(Number(process.env.MON_READ_LIMIT) || 120);

// navigator.sendBeacon can only send text/plain without a CORS preflight.
const beaconBody = express.text({ type: 'text/plain', limit: '100kb' });

router.post('/session',          ingestLimit, beaconBody, c.createSession);
router.post('/events',           ingestLimit, beaconBody, c.addEvents);
router.patch('/session/:id/app', ingestLimit, beaconBody, c.updateSessionApp);

router.get('/sessions',     readLimit, c.getSessions);
router.get('/sessions/:id', readLimit, c.getSessionEvents);
router.get('/stats',        readLimit, c.getStats);
router.get('/errors',       readLimit, c.getErrorGroups);
router.get('/vitals',       readLimit, c.getVitals);

router.get('/cleanup',  c.cleanupInfo);
router.post('/cleanup', c.cleanupSessions);

module.exports = router;
