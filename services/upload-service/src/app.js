import express from 'express';
import { connectDB, getMongoStatus, getMongoUri } from './config/db.js';
import { getRedisStatus } from './config/redis.js';
import authRoutes from './routes/auth.routes.js';
import importRoutes from './routes/import.routes.js';

const app = express();

app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

// Reuse/initialize MongoDB connection on cold Vercel Function starts.
async function ensureDatabase(_req, _res, next) {
  try {
    await connectDB();
    return next();
  } catch (err) {
    err.statusCode = 503;
    return next(err);
  }
}

app.get('/health', async (_req, res) => {
  if (getMongoUri() && getMongoStatus() === 'disconnected') {
    await connectDB().catch(() => {});
  }

  res.status(200).json({
    status: 'ok',
    services: {
      mongodb: getMongoStatus(),
      redis: getRedisStatus(),
    },
  });
});

app.use('/api', ensureDatabase);
app.use('/api/auth', authRoutes);
app.use('/api/imports', importRoutes);

app.use((req, res) => {
  res.status(404).json({
    error: `Route ${req.method} ${req.path} not found.`,
  });
});

app.use((err, _req, res, _next) => {
  if (res.headersSent) return;

  if (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400)) {
    return res.status(400).json({ error: 'Invalid JSON request body.' });
  }

  if (err.type === 'entity.too.large' || err.status === 413) {
    return res.status(413).json({ error: 'Request payload is too large.' });
  }

  const status = err.statusCode || err.status || 500;
  const message =
    status >= 500 && process.env.NODE_ENV === 'production'
      ? 'Internal server error.'
      : err.message || 'Internal server error.';

  return res.status(status).json({ error: message });
});

export default app;
