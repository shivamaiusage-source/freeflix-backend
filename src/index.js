const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
require('dotenv').config();

const authRoutes    = require('./routes/auth.routes');
const videoRoutes   = require('./routes/video.routes');
const historyRoutes = require('./routes/history.routes');
const ratingRoutes  = require('./routes/rating.routes');
const mylistRoutes  = require('./routes/mylist.routes');
const ragRoutes        = require('./rag/routes/rag.routes');
const monitoringRoutes = require('./monitoring/monitoring.routes');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(helmet());
app.use(cors({
  origin: [
    'http://localhost:4200',
    'https://shivamsingh.website',
    'https://www.shivamsingh.website'
  ],
  credentials: true,
  allowedHeaders: ['Content-Type', 'Authorization', 'session-id']
}));
app.use(morgan('dev'));
app.use(express.json());
const staticHeaders = require('./middleware/static-headers');
app.use(staticHeaders);
app.use(express.static('public'));

app.use('/api/auth',    authRoutes);
app.use('/api/videos',  videoRoutes);
app.use('/api/history', historyRoutes);
app.use('/api/ratings', ratingRoutes);
app.use('/api/mylist',  mylistRoutes);
app.use('/api/rag',        ragRoutes);
app.use('/api/monitoring', monitoringRoutes);

app.get('/', (req, res) => {
  res.json({ message: 'FreeFlix API is running 🎬' });
});

// Cheap keep-alive / uptime endpoint (no database work).
app.get('/api/health', (req, res) => {
  res.json({ ok: true, uptimeSeconds: Math.round(process.uptime()) });
});

app.use((err, req, res, next) => {
  // Body-parser errors carry a 4xx status (bad JSON → 400, too large → 413).
  // Keep it, so clients such as the recorder don't retry a request that can never succeed.
  if (err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ error: err.type || 'Bad request' });
  }
  console.error(err.stack);
  res.status(500).json({ error: 'Something went wrong', message: err.message });
});

app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});

// Monitoring: additive schema migration, then (opt-in) daily retention cleanup.
// Both are best-effort and never stop the API from serving.
// Automatic deletion only runs when MON_RETENTION_DAYS is set explicitly.
const { migrateMonitoring } = require('./monitoring/migrate');
const { runRetention } = require('./monitoring/monitoring.controller');
const retention = () => runRetention()
  .then(n => n && console.log(`🧹 Monitoring retention removed ${n} old sessions`))
  .catch(err => console.error('Monitoring retention failed:', err.message));
migrateMonitoring().then(ok => {
  if (!ok || !process.env.MON_RETENTION_DAYS) return;
  retention();
  setInterval(retention, 24 * 3600 * 1000).unref();
});
