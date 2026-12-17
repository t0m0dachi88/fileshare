import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import app from './app.js';
import { connectDB, disconnectDB } from './config/db.js';
import { connectRedis, disconnectRedis } from './config/redis.js';
import { getJwtSecret } from './middleware/auth.js';
import { closeImportQueue } from './queues/import.queue.js';

const PORT = Number.parseInt(process.env.PORT, 10) || 3000;

export async function startServer() {
  getJwtSecret();

  await connectDB();
  console.log('[MongoDB] Connected');

  await connectRedis();
  console.log('[Redis] Connected');

  const server = app.listen(PORT, () => {
    console.log(`[Server] Listening on http://localhost:${PORT}`);
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Server] Received ${signal}, shutting down...`);
    server.close(async () => {
      try {
        await closeImportQueue();
        await Promise.allSettled([disconnectRedis(), disconnectDB()]);
      } finally {
        process.exit(0);
      }
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return server;
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

// Never bind a port when imported by Vercel Functions.
if (isMainModule && !process.env.VERCEL) {
  startServer().catch((err) => {
    console.error('[Startup] Failed to start server:', err.message);
    process.exit(1);
  });
}

export default app;
