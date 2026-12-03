  const path = require('path');
  const fs = require('fs');
  const dotenv = require('dotenv');

  for (const envPath of [
    path.join(__dirname, '.env'),
    path.resolve(process.cwd(), '.env'),
    '/etc/secrets/.env'
  ]) {
    if (fs.existsSync(envPath)) {
      dotenv.config({ path: envPath });
    }
  }

  const express = require('express');
  const mongoose = require('mongoose');
  const cors = require('cors');
  const helmet = require('helmet');
  const morgan = require('morgan');
  const rateLimit = require('express-rate-limit');

  const app = express();
  app.set('trust proxy', 1);

  // Ensure upload and local data directories exist
  fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
  ['pdfs','images','audio','video','generated'].forEach(d => {
    fs.mkdirSync(path.join(__dirname, 'uploads', d), { recursive: true });
  });

  // Security & JWT Secret Enforcement
const {
  validateJwtSecret,
  getJwtSecret
} = require('./middleware/auth');

const jwtValidation = validateJwtSecret(process.env.JWT_SECRET, process.env.NODE_ENV);
const hasPersistentJwtSecret = jwtValidation.valid;

if (!hasPersistentJwtSecret) {
  if (process.env.NODE_ENV === 'production') {
    console.error(`❌ [JWT Fatal Config] ${jwtValidation.reason}`);
    console.error('👉 Set a persistent JWT_SECRET (>= 32 chars; 64-char hex recommended) in Render Dashboard -> Environment.');
  } else {
    // Non-production fallback keeps local dev/test zero-config
    process.env.JWT_SECRET = getJwtSecret();
  }
}

// Validate production MONGODB_URI without hardcoding credentials or falling back to localhost
if (process.env.NODE_ENV === 'production') {
  const rawMongo = (process.env.MONGODB_URI || '').trim();
  const isLocalHost = /^mongodb(?:\+srv)?:\/\/(?:[^@]+@)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])/i.test(rawMongo);
  if (!rawMongo) {
    console.error('❌ [DB Config Error] MONGODB_URI is not set in Render environment variables.');
  } else if (isLocalHost) {
    console.error('❌ [DB Config Error] MONGODB_URI points to localhost, which is invalid in production.');
  }
}

// Security headers
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

const envAllowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

const allowedOrigins = [
  'http://localhost:3000',
  'http://localhost:5173',
  'http://localhost:5000',
  'https://notivexa.com',
  'https://www.notivexa.com',
  'https://notivexa.onrender.com',
  process.env.RENDER_EXTERNAL_URL,
  process.env.FRONTEND_URL,
  ...envAllowedOrigins
]
  .filter(Boolean)
  .map(o => String(o).trim().replace(/\/+$/, ''));

app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    const normalizedOrigin = String(origin).trim().replace(/\/+$/, '');
    if (allowedOrigins.includes(normalizedOrigin)) return callback(null, true);
    if (/^https:\/\/notivexa(-[a-z0-9-]+)?\.onrender\.com$/i.test(normalizedOrigin)) {
      return callback(null, true);
    }
    // In local development or test mode, allow localhost/127.0.0.1
    if (process.env.NODE_ENV !== 'production' && /localhost|127\.0\.0\.1/.test(normalizedOrigin)) {
      return callback(null, true);
    }
    return callback(new Error('CORS blocked: Origin not authorized.'));
  },
  credentials: true,
  methods: ['GET','POST','PUT','DELETE','PATCH','OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Idempotency-Key']
}));

app.use(rateLimit({ windowMs: 15 * 60 * 1000, max: 500, message: { error: 'Too many requests.' } }));
app.use(morgan('dev'));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Helper to extract JWT token from Authorization header or ?token= query parameter
function getAuthTokenFromReq(req) {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    return authHeader.split(' ')[1];
  }
  if (req.query && req.query.token) {
    return req.query.token;
  }
  return null;
}

const jwt = require('jsonwebtoken');

function authenticateMediaRequest(req, res, next) {
  const token = getAuthTokenFromReq(req);
  if (!token) {
    return res.status(401).json({ error: 'Authentication required. No token provided.' });
  }
  try {
    const decoded = jwt.verify(token, getJwtSecret());
    if (!decoded || !decoded.id) {
      return res.status(401).json({ error: 'Invalid authentication token.' });
    }
    req.userId = decoded.id.toString();
    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Authentication session expired. Please sign in again.' });
    }
    return res.status(401).json({ error: 'Invalid authentication token.' });
  }
}

// Authenticated & authorized access to extracted diagrams/images with IDOR & path-traversal prevention
app.get('/uploads/images/extracted/:docId/:fileName', authenticateMediaRequest, async (req, res, next) => {
  const safeDocId = path.basename(req.params.docId);
  const safeFileName = path.basename(req.params.fileName);
  const uploadsDir = path.resolve(__dirname, 'uploads/images/extracted');
  const targetPath = path.resolve(uploadsDir, safeDocId, safeFileName);

  if (!targetPath.startsWith(uploadsDir)) {
    return res.status(400).json({ error: 'Invalid path parameter.' });
  }

  // Multi-tenant authorization check: user must own the document or document is public demo
  try {
    const { Document } = require('./models');
    const localStore = require('./utils/localStore');
    let doc = null;
    if (mongoose.connection.readyState === 1) {
      try { doc = await Document.findById(safeDocId).lean(); } catch {}
    }
    if (!doc) doc = localStore.getDocById(safeDocId);

    if (!doc) {
      return res.status(404).json({ error: 'Document image not found.' });
    }

    const docOwner = (doc.user?._id || doc.user || '').toString();
    if (docOwner !== req.userId && !doc.isDemo) {
      return res.status(403).json({ error: 'Access denied: You do not own this document.' });
    }

    if (fs.existsSync(targetPath)) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-transform, max-age=3600');
      return res.sendFile(targetPath);
    }

    if (Array.isArray(doc.diagrams)) {
      const match = doc.diagrams.find(d => d.fileName === safeFileName);
      if (match && match.base64) {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, Buffer.from(match.base64, 'base64'));
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, no-transform, max-age=3600');
        return res.sendFile(targetPath);
      }
    }

    if (doc.filePath && fs.existsSync(doc.filePath) && doc.fileType === 'image') {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.copyFileSync(doc.filePath, targetPath);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-transform, max-age=3600');
      return res.sendFile(targetPath);
    }
  } catch (err) {
    console.warn('[Diagram Static Restore Error]', err.message);
  }
  return res.status(404).json({ error: 'Image file not found.' });
});

// Authenticated & authorized Range-Streaming for generated MP4 videos
app.get('/uploads/video/:filename', authenticateMediaRequest, async (req, res, next) => {
  const safeFileName = path.basename(req.params.filename);
  const uploadsDir = path.resolve(__dirname, 'uploads/video');
  const filePath = path.resolve(uploadsDir, safeFileName);

  if (!filePath.startsWith(uploadsDir) || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Video not found.' });
  }

  // Multi-tenant check: verify that user owns the document/output or VideoJob associated with this video
  try {
    const { Document, VideoJob } = require('./models');
    const localStore = require('./utils/localStore');
    let isOwner = false;

    if (mongoose.connection.readyState === 1) {
      const doc = await Document.findOne({
        user: req.userId,
        $or: [
          { 'outputs.fileName': safeFileName },
          { 'outputs.filePath': { $regex: safeFileName, $options: 'i' } }
        ]
      });
      if (doc) isOwner = true;

      if (!isOwner) {
        const job = await VideoJob.findOne({
          user: req.userId,
          $or: [
            { finalVideoUrl: { $regex: safeFileName, $options: 'i' } },
            { finalVideoPath: { $regex: safeFileName, $options: 'i' } },
            { 'clips.fileName': safeFileName }
          ]
        });
        if (job) isOwner = true;
      }
    }

    if (!isOwner) {
      const userDocs = localStore.getDocsByUser(req.userId);
      isOwner = userDocs.some(d => (d.outputs || []).some(o => o.fileName === safeFileName || (o.filePath && o.filePath.includes(safeFileName))));
    }

    if (!isOwner) {
      const userJobs = localStore.getVideoJobsByUser(req.userId);
      isOwner = userJobs.some(j => (j.finalVideoUrl && j.finalVideoUrl.includes(safeFileName)) || (j.finalVideoPath && j.finalVideoPath.includes(safeFileName)) || (j.clips || []).some(c => c.fileName === safeFileName));
    }

    // Allow public sample demo video if matching sample
    if (!isOwner && (safeFileName === 'sample_lecture.mp4' || safeFileName === 'teacher_stock.mp4')) {
      isOwner = true;
    }

    if (!isOwner) {
      return res.status(403).json({ error: 'Access denied: You do not own this video resource.' });
    }
  } catch (err) {
    console.warn('[Video Auth Error]', err.message);
    return res.status(500).json({ error: 'Authorization check failed.' });
  }

  res.sendFile(filePath, {
    acceptRanges: true,
    headers: {
      'Content-Type': 'video/mp4',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-transform, max-age=3600'
    }
  }, (err) => {
    if (err && !res.headersSent) {
      if (err.code === 'ECONNRESET' || err.code === 'EPIPE') return;
      next(err);
    }
  });
});

// Authenticated & authorized access to generated audio and lecture podcasts
app.get('/uploads/audio/:filename', authenticateMediaRequest, async (req, res, next) => {
  const safeFileName = path.basename(req.params.filename);
  const uploadsDir = path.resolve(__dirname, 'uploads/audio');
  const filePath = path.resolve(uploadsDir, safeFileName);

  if (!filePath.startsWith(uploadsDir) || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Audio file not found.' });
  }

  try {
    const { Document, VideoJob } = require('./models');
    const localStore = require('./utils/localStore');
    let isOwner = false;

    if (mongoose.connection.readyState === 1) {
      const doc = await Document.findOne({
        user: req.userId,
        $or: [
          { 'outputs.fileName': safeFileName },
          { 'outputs.filePath': { $regex: safeFileName, $options: 'i' } }
        ]
      });
      if (doc) isOwner = true;

      if (!isOwner) {
        const job = await VideoJob.findOne({
          user: req.userId,
          $or: [
            { audioUrl: { $regex: safeFileName, $options: 'i' } },
            { finalVideoPath: { $regex: safeFileName, $options: 'i' } }
          ]
        });
        if (job) isOwner = true;
      }
    }

    if (!isOwner) {
      const userDocs = localStore.getDocsByUser(req.userId);
      isOwner = userDocs.some(d => (d.outputs || []).some(o => o.fileName === safeFileName || (o.filePath && o.filePath.includes(safeFileName))));
    }

    if (!isOwner) {
      const userJobs = localStore.getVideoJobsByUser(req.userId);
      isOwner = userJobs.some(j => (j.audioUrl && j.audioUrl.includes(safeFileName)));
    }

    if (!isOwner) {
      return res.status(403).json({ error: 'Access denied: You do not own this audio resource.' });
    }
  } catch (err) {
    console.warn('[Audio Auth Error]', err.message);
    return res.status(500).json({ error: 'Authorization check failed.' });
  }

  res.sendFile(filePath, {
    acceptRanges: true,
    headers: {
      'Content-Type': 'audio/mpeg',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-transform, max-age=3600'
    }
  }, (err) => {
    if (err && !res.headersSent) {
      if (err.code === 'ECONNRESET' || err.code === 'EPIPE') return;
      next(err);
    }
  });
});

// Authenticated & authorized access to generated PDFs, DOCX, and PPTX notes
app.get('/uploads/generated/:filename', authenticateMediaRequest, async (req, res, next) => {
  const safeFileName = path.basename(req.params.filename);
  const uploadsDir = path.resolve(__dirname, 'uploads/generated');
  const filePath = path.resolve(uploadsDir, safeFileName);

  if (!filePath.startsWith(uploadsDir) || !fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'Generated document not found.' });
  }

  try {
    const { Document } = require('./models');
    const localStore = require('./utils/localStore');
    let isOwner = false;

    if (mongoose.connection.readyState === 1) {
      const doc = await Document.findOne({
        user: req.userId,
        $or: [
          { 'outputs.fileName': safeFileName },
          { 'outputs.filePath': { $regex: safeFileName, $options: 'i' } }
        ]
      });
      if (doc) isOwner = true;
    }

    if (!isOwner) {
      const userDocs = localStore.getDocsByUser(req.userId);
      isOwner = userDocs.some(d => (d.outputs || []).some(o => o.fileName === safeFileName || (o.filePath && o.filePath.includes(safeFileName))));
    }

    // Allow transient export files with cryptographically random UUIDs generated for authenticated users
    // (e.g. hw_uuid.pdf, notes_uuid.pdf, paper_uuid.pdf, ppt_uuid.pdf, ppt_uuid.pptx, doc_uuid.docx)
    const isExportFile = /^(hw|notes|paper|ppt|doc|export)_[0-9a-fA-F-]{36}\.(pdf|docx|pptx)$/.test(safeFileName);

    if (!isOwner && !isExportFile) {
      return res.status(403).json({ error: 'Access denied: You do not own this generated document.' });
    }
  } catch (err) {
    console.warn('[Generated Doc Auth Error]', err.message);
    return res.status(500).json({ error: 'Authorization check failed.' });
  }

  res.sendFile(filePath, {
    headers: {
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-transform, max-age=3600'
    }
  });
});

// Block direct unauthenticated access to all private document, media, and upload stores
app.use(['/uploads/docs', '/uploads/pdfs', '/uploads/audio', '/uploads/video', '/uploads/generated', '/uploads/images'], (req, res) => {
  res.status(403).json({ error: 'Direct access to private document and media storage is forbidden. Use authenticated endpoints.' });
});

// Explicitly serve only public stock media assets
const PUBLIC_STOCK_FILES = new Set(['classroom_bg.png', 'teacher_stock.mp4']);
app.get('/uploads/:filename', (req, res, next) => {
  const safeFileName = path.basename(req.params.filename);
  if (PUBLIC_STOCK_FILES.has(safeFileName)) {
    const target = path.join(__dirname, 'uploads', safeFileName);
    if (fs.existsSync(target)) {
      return res.sendFile(target);
    }
  }
  res.status(403).json({ error: 'Direct access to upload storage is forbidden.' });
});

// Routes
const { ensureDbState, startMongoManager, resolveMongoUri, isDatabaseConfigured, maskMongoUri } = require('./utils/dbSync');

// Ensure MongoDB connection completes before processing DB-backed requests
app.use('/api', async (req, res, next) => {
  if (req.path === '/health' || req.path === '/setup') return next();
  const ready = await ensureDbState(12000);
  if (!ready && process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_MODE !== 'true') {
    console.error(`[DB Unavailable] Rejecting ${req.method} ${req.originalUrl}: readyState=${mongoose.connection.readyState}`);
    return res.status(503).json({
      error: 'Database service is connecting or unavailable. Please check MONGODB_URI and try again shortly.'
    });
  }
  next();
});

const aiLimiter = rateLimit({ windowMs: 60 * 1000, max: 30 });
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 150,
  message: { error: 'Too many authentication attempts. Please try again after a few minutes.' }
});
app.use('/api/auth',       authLimiter, require('./routes/auth'));
app.use('/api/documents',  require('./routes/documents'));
app.use('/api/generate',   aiLimiter, require('./routes/generate'));
app.use('/api/flashcards', require('./routes/flashcards'));
app.use('/api/chatbot',    aiLimiter, require('./routes/chatbot'));
app.use('/api/library',    require('./routes/library'));
app.use('/api/ebooks',     require('./routes/ebooks'));
app.use('/api/planner',    require('./routes/planner'));
app.use('/api/video-studio', aiLimiter, require('./routes/videoStudio'));

// API Setup status endpoint
const emailService = require('./services/emailService');
app.get('/api/setup', (req, res) => {
  const keys = {
    gemini:     process.env.GEMINI_API_KEY,
    groq:       process.env.GROQ_API_KEY,
    claude:     process.env.ANTHROPIC_API_KEY,
    googleTTS:  process.env.GOOGLE_TTS_API_KEY,
    elevenLabs: process.env.ELEVENLABS_API_KEY,
    veo:        process.env.VEO_MODEL || process.env.GEMINI_API_KEY,
  };
  const status = {};
  const instructions = {};
  
  Object.entries(keys).forEach(([name, val]) => {
    status[name] = !!(val && !val.startsWith('your_'));
  });
  status.email = emailService.isEmailConfigured();
  
  if (!status.gemini && !status.groq && !status.claude) {
    instructions.ai = 'Add GROQ_API_KEY (free at console.groq.com) or GEMINI_API_KEY (free at aistudio.google.com)';
  }
  if (!status.googleTTS && !status.elevenLabs) {
    instructions.tts = 'Using high-speed Edge TTS for audio narration.';
  }
  const emailStatus = emailService.getEmailStatus();
  if (!emailStatus.configured) {
    instructions.email = emailStatus.issue ||
      'Configure Gmail SMTP credentials (EMAIL_HOST=smtp.gmail.com, EMAIL_PORT=587, EMAIL_SECURE=false, EMAIL_USER, EMAIL_PASS, EMAIL_FROM).';
  }

  res.json({ 
    status,
    hasAI: Boolean(status.gemini || status.groq || status.claude),
    hasTTS: Boolean(status.googleTTS || status.elevenLabs),
    edgeTTS: true,
    email: {
      configured: emailStatus.configured,
      provider: emailStatus.provider,
      transportMode: emailStatus.transportMode,
      host: emailStatus.host,
      port: emailStatus.port,
      secure: emailStatus.secure,
      hasFromAddress: emailStatus.hasFromAddress,
      senderConfigured: emailStatus.senderConfigured,
      issue: emailStatus.issue
    },
    database: {
      configured: isDatabaseConfigured(),
      connected: mongoose.connection.readyState === 1,
      setupRequired: !isDatabaseConfigured() && process.env.NODE_ENV !== 'production'
    },
    jwtConfigured: validateJwtSecret(process.env.JWT_SECRET, process.env.NODE_ENV).valid,
    instructions,
    freeAPIs: [
      { name: 'Google Gemini (FREE)', url: 'https://aistudio.google.com', envKey: 'GEMINI_API_KEY', description: 'Free Gemini 3.8 Flash AI' },
      { name: 'Groq AI (FREE)', url: 'https://console.groq.com', envKey: 'GROQ_API_KEY', description: 'Free ultra-fast Llama 3 & Qwen AI' },
      { name: 'Google TTS (FREE)', url: 'https://console.cloud.google.com', envKey: 'GOOGLE_TTS_API_KEY', description: '1M chars/month free audio' },
      { name: 'ElevenLabs (FREE)', url: 'https://elevenlabs.io', envKey: 'ELEVENLABS_API_KEY', description: '10K chars/month free audio' },
    ]
  });
});

let pkgVersion = '2.0.0';
try {
  pkgVersion = require('../package.json').version || '2.0.0';
} catch {}

app.get('/api/health', (req, res) => {
  const isProd = process.env.NODE_ENV === 'production';
  const dbConnected = mongoose.connection.readyState === 1;
  const dbConnecting = mongoose.connection.readyState === 2;
  const dbState = ['disconnected', 'connected', 'connecting', 'disconnecting'][mongoose.connection.readyState] || 'unknown';
  const status = dbConnected
    ? 'ok'
    : (isProd ? (dbConnecting ? 'starting' : 'unhealthy') : 'degraded');
  // Return 503 only when explicitly requested (?strict=true) so Render proxy does not kill booting/reconnecting containers with 502
  const strict = req.query.strict === 'true';
  const httpStatus = (strict && isProd && !dbConnected) ? 503 : 200;
  const emailStatus = emailService.getEmailStatus();
  const jwtStatus = validateJwtSecret(process.env.JWT_SECRET, process.env.NODE_ENV);

  res.status(httpStatus).json({
    ok: status === 'ok',
    status,
    app: 'Notivexa v2.0',
    version: pkgVersion,
    nodeVersion: process.version,
    environment: process.env.NODE_ENV || 'development',
    dbConnected,
    dbState,
    storageMode: dbConnected ? 'mongodb_atlas' : (isProd ? 'offline_error' : 'autonomous_local_storage'),
    database: {
      configured: isDatabaseConfigured(),
      connected: dbConnected,
      state: dbState
    },
    email: {
      configured: emailStatus.configured,
      provider: emailStatus.provider,
      transportMode: emailStatus.transportMode,
      host: emailStatus.host,
      port: emailStatus.port,
      senderConfigured: emailStatus.senderConfigured,
      issue: emailStatus.issue
    },
    auth: {
      jwtConfigured: jwtStatus.valid
    },
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString()
  });
});

function isMalformedOrProbePath(reqPath) {
  if (!reqPath || typeof reqPath !== 'string') return false;
  return (
    /^\/(https?:|ftp:|mailto:|javascript:|data:)/i.test(reqPath) ||
    reqPath.includes('://') ||
    /^\/\.(env|git|htaccess|htpasswd)/i.test(reqPath) ||
    /\.(php|asp|aspx|jsp|sql|bak)$/i.test(reqPath)
  );
}

// Serve frontend dist in production or when built
const distPath = path.join(__dirname, '../frontend/dist');
if (fs.existsSync(distPath)) {
  app.use(express.static(distPath));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/uploads')) return next();
    if (isMalformedOrProbePath(req.path)) {
      return res.status(404).json({ error: `Route not found: ${req.originalUrl}` });
    }
    res.sendFile(path.join(distPath, 'index.html'));
  });
}

function isDatabaseConnectionError(err) {
  if (!err) return false;
  const name = String(err.name || '');
  const msg = String(err.message || '');
  return (
    name.includes('MongoServerSelectionError') ||
    name.includes('MongoNetworkError') ||
    name.includes('MongoNotConnectedError') ||
    name.includes('MongoTimeoutError') ||
    (name === 'MongooseError' && /initial connection|buffering timed out|Client must be connected/i.test(msg))
  );
}

// Centralized Error Handler
app.use((req, res, next) => res.status(404).json({ error: `Route not found: ${req.originalUrl}` }));
app.use((err, req, res, next) => {
  const safeMsg = maskMongoUri(String(err.message || 'Unknown error'));
  const isProd = process.env.NODE_ENV === 'production';

  if (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400)) {
    console.warn(`[WARN 400] ${req.method} ${req.originalUrl}: Invalid JSON body`);
    return res.status(400).json({ error: 'Invalid JSON request payload.' });
  }
  if (err.message && err.message.includes('CORS blocked')) {
    console.warn(`[WARN 403] ${req.method} ${req.originalUrl}: ${safeMsg}`);
    return res.status(403).json({ error: err.message });
  }
  if (err.code === 'LIMIT_FILE_SIZE') {
    const maxBytes = parseInt(process.env.MAX_FILE_SIZE) || 1073741824;
    const maxMb = Math.round(maxBytes / (1024 * 1024));
    const label = maxMb >= 1024 ? (maxMb / 1024).toFixed(0) + ' GB' : maxMb + ' MB';
    return res.status(400).json({ error: 'File too large. Maximum file size is ' + label + '.' });
  }
  if (err.name === 'ValidationError') {
    const details = Object.values(err.errors || {}).map(e => e.message).filter(Boolean).join(', ');
    console.warn(`[WARN 400] ${req.method} ${req.originalUrl} ValidationError: ${details || safeMsg}`);
    return res.status(400).json({ error: details || 'Invalid request data.' });
  }
  if (err.name === 'CastError') {
    console.warn(`[WARN 400] ${req.method} ${req.originalUrl} CastError: ${safeMsg}`);
    return res.status(400).json({ error: 'Invalid identifier format.' });
  }
  if (err.code === 11000) {
    console.warn(`[WARN 409] ${req.method} ${req.originalUrl} Duplicate key error`);
    return res.status(409).json({ error: 'Resource already exists.' });
  }
  if (err.name === 'JsonWebTokenError' || err.name === 'TokenExpiredError') {
    console.warn(`[WARN 401] ${req.method} ${req.originalUrl} JWT error: ${safeMsg}`);
    return res.status(401).json({ error: 'Invalid or expired authentication token.' });
  }
  if (isDatabaseConnectionError(err)) {
    console.error(`[ERROR 503 DB] ${req.method} ${req.originalUrl} (${err.name}): ${safeMsg}`);
    return res.status(503).json({ error: 'Database service is temporarily unavailable. Please try again shortly.' });
  }

  const status = err.status || 500;
  console.error(`[ERROR ${status}] ${req.method} ${req.originalUrl} (${err.name || 'Error'}): ${safeMsg}`);
  if (!isProd && err.stack) {
    console.error(maskMongoUri(err.stack));
  }
  const message = isProd && status === 500
    ? 'Internal server error'
    : (safeMsg || 'Internal server error');
  res.status(status).json({ error: message });
});

// Database Connection & Synchronization Manager
const PORT = process.env.PORT || 5000;
mongoose.set('bufferCommands', false);

const effectiveMongoUri = resolveMongoUri(process.env.MONGODB_URI);
let initialDbPromise = Promise.resolve(false);
if (effectiveMongoUri) {
  initialDbPromise = startMongoManager(effectiveMongoUri);
} else if (process.env.NODE_ENV === 'production') {
  console.error('❌ [DB Fatal Config] Starting in degraded mode without valid production MONGODB_URI.');
} else {
  console.warn('⚠️  Starting server without MongoDB. Local storage will be used.');
}

let server = null;
async function startServer() {
  if (process.env.NODE_ENV === 'production') {
    const prodJwt = validateJwtSecret(process.env.JWT_SECRET, 'production');
    if (!prodJwt.valid) {
      throw new Error(`JWT_SECRET invalid in production: ${prodJwt.reason}`);
    }
  }
  if (effectiveMongoUri) {
    // Wait for initial MongoDB Atlas handshake before opening HTTP traffic (bounded so Render port scan never times out)
    await Promise.race([
      initialDbPromise,
      new Promise(resolve => setTimeout(resolve, 12000))
    ]);
  }
  server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Notivexa running on http://localhost:${PORT}`);
    const emailInit = emailService.getEmailStatus();
    if (emailInit.configured) {
      console.info(
        `📧 Email service initialized (mode=${emailInit.transportMode}, provider=${emailInit.provider}, host=${emailInit.host}, port=${emailInit.port}, secure=${emailInit.secure}, sender=${emailInit.senderConfigured ? 'verified' : 'invalid'})`
      );
      if (process.env.NODE_ENV !== 'test') {
        emailService.verifyEmailTransport({ force: true }).catch(() => {});
      }
    } else {
      console.warn(
        `⚠️  Email service unconfigured: ${emailInit.issue || 'Set EMAIL_HOST, EMAIL_PORT, EMAIL_USER, EMAIL_PASS, and EMAIL_FROM.'}`
      );
    }
  });
  // Keep sockets open longer than Render / Cloudflare reverse proxies (prevents net::ERR_CONNECTION_CLOSED)
  server.keepAliveTimeout = 120 * 1000;
  server.headersTimeout = 125 * 1000;
  server.requestTimeout = 300 * 1000;

  process.on('unhandledRejection', (reason) => {
    const msg = reason && reason.stack ? reason.stack : String(reason || '');
    console.error('[UnhandledRejection]', maskMongoUri(msg));
  });
}

if (require.main === module) {
  startServer().catch(err => {
    console.error('[Startup Fatal Error]', maskMongoUri(err?.message || String(err)));
    process.exit(1);
  });
}

function handleGracefulShutdown(signal) {
  console.log(`[SHUTDOWN] Received ${signal}. Closing server gracefully...`);
  emailService.resetTransporter();
  if (server) {
    server.close(async () => {
      console.log('[SHUTDOWN] HTTP server closed.');
      try {
        await mongoose.connection.close(false);
        console.log('[SHUTDOWN] MongoDB connection closed.');
      } catch (err) {
        console.warn('[SHUTDOWN] Error closing MongoDB connection:', err.message);
      }
      process.exit(0);
    });
  } else {
    process.exit(0);
  }
}

process.on('SIGTERM', () => handleGracefulShutdown('SIGTERM'));
process.on('SIGINT', () => handleGracefulShutdown('SIGINT'));

module.exports = app;
