const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const cors = require('cors');
require('dotenv').config();

const db = require('./db');
const { initSocket } = require('./socket');
const { router: authRouter } = require('./routes/auth');
const menuRouter = require('./routes/menu');
const tablesRouter = require('./routes/tables');
const ordersRouter = require('./routes/orders');

const app = express();
const server = http.createServer(app);

// Trust proxy headers on cloud PaaS (Render / Vercel / Railway) for accurate IP & protocol
app.set('trust proxy', 1);

// Initialize WebSockets
initSocket(server);

// Middleware
app.use(cors({ origin: '*' }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use('/images', express.static(path.join(__dirname, '..', 'client', 'public', 'images')));

// Ensure database is initialized before handling any API request
app.use('/api', async (req, res, next) => {
  if (req.path === '/health') return next();
  try {
    await db.init();
    next();
  } catch (err) {
    console.error('[DB Init Middleware Error]:', err.message);
    return res.status(503).json({
      success: false,
      message: 'Database sedang bersiap atau gagal terhubung. Mohon coba beberapa saat lagi.',
    });
  }
});

// API Routes
app.use('/api/auth', authRouter);
app.use('/api/menu', menuRouter);
app.use('/api/tables', tablesRouter);
app.use('/api/orders', ordersRouter);

// Health check endpoint (includes database persistence diagnostic)
app.get('/api/health', async (req, res) => {
  try {
    await db.init();
    await db.get('SELECT 1 as ok');
    return res.json({
      status: 'online',
      timestamp: new Date().toISOString(),
      service: 'La Java Cafe & Resto — Real-Time Self Order Engine',
      database: db.driver,
      persistent: db.isPostgres,
      ...(process.env.NODE_ENV === 'production' && !db.isPostgres
        ? {
            warning:
              'Running ephemeral SQLite in production. Set DATABASE_URL to PostgreSQL (Supabase) so passwords & orders persist across restarts.',
          }
        : {}),
    });
  } catch (err) {
    return res.status(503).json({
      status: 'degraded',
      timestamp: new Date().toISOString(),
      database: db.driver,
      persistent: db.isPostgres,
      error: err.message,
    });
  }
});

// Serve frontend in production if built
const clientDist = path.join(__dirname, '..', 'client', 'dist');
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.use((req, res) => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

const PORT = process.env.PORT || 5000;

async function startServer() {
  try {
    await db.init();
  } catch (err) {
    console.error('❌ [FATAL] Failed to initialize database on startup:', err);
    process.exit(1);
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log('========================================================');
    console.log(`🚀 LA JAVA CAFE & RESTO SERVER RUNNING AT: http://localhost:${PORT}`);
    console.log(`🗄️  Database Engine: ${db.driver.toUpperCase()} (${db.isPostgres ? 'PERSISTENT' : 'LOCAL FILE'})`);
    console.log(`📡 Socket.IO Real-Time Engine Active`);
    console.log('========================================================');
  });
}

startServer();
