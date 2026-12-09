const express = require('express');
const router = express.Router();
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const {
  uploadPdf, pdfChat, portfolioChat,
  getDocuments, cleanupSessions, cleanupInfo, getModelStatus
} = require('../controllers/rag.controller');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf') cb(null, true);
    else cb(Object.assign(new Error('Only PDF files allowed'), { status: 400 }));
  }
});

// Upload errors (too large, not a PDF) are the visitor's to fix: answer 4xx with a clear message.
const uploadSingle = (req, res, next) => upload.single('pdf')(req, res, err => {
  if (!err) return next();
  const tooLarge = err.code === 'LIMIT_FILE_SIZE';
  res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? 'File too large. Maximum size is 10MB' : err.message });
});

/* Every answer costs Gemini quota, so limit per visitor. Behind Cloudflare and Render,
   req.ip is a proxy address shared by everyone: key on Cloudflare's client-IP header. */
const limiter = (windowMs, limit, message) => rateLimit({
  windowMs, limit,
  keyGenerator: req => req.get('cf-connecting-ip') || req.ip,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  validate: { xForwardedForHeader: false },
  message: { error: message },
});
const env = (name, def) => Number(process.env[name]) || def;
const askPerMinute = limiter(60 * 1000, env('RAG_ASK_PER_MIN', 15), 'Too many questions. Please wait a minute.');
const askPerDay = limiter(24 * 3600 * 1000, env('RAG_ASK_PER_DAY', 200), 'Daily question limit reached. Please come back tomorrow.');
const uploadPerHour = limiter(3600 * 1000, env('RAG_UPLOADS_PER_HOUR', 10), 'Too many uploads. Please try again later.');

router.post('/upload', uploadPerHour, uploadSingle, uploadPdf);
router.post('/chat', askPerMinute, askPerDay, pdfChat);
router.post('/portfolio', askPerMinute, askPerDay, portfolioChat);
router.get('/documents', getDocuments);
router.get('/model-status', getModelStatus);
router.get('/cleanup',  cleanupInfo);
router.post('/cleanup', cleanupSessions);

module.exports = router;
