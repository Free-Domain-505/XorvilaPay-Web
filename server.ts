import 'dotenv/config';
import { loadEnvLocal } from './backend/src/security/envLocalStore.ts';
loadEnvLocal();
import express from 'express';
import cookieParser from 'cookie-parser';
import path from 'node:path';
import fs from 'node:fs';
import { createServer as createViteServer } from 'vite';
import { ensureDefaultMerchantAndSeed, getDb } from './backend/src/database/db.ts';
import { authRouter } from './backend/src/routes/authRoutes.ts';
import { publicV1Router } from './backend/src/routes/publicV1Routes.ts';
import { adminRouter } from './backend/src/routes/adminRoutes.ts';
import { fundsWalletRouter } from './backend/src/routes/fundsWalletRoutes.ts';
import { getWorkerSupervisor } from './backend/src/workers/backgroundWorkers.ts';
import { logStructured } from './backend/src/utils/logger.ts';

const PORT = Number(process.env.PORT ?? 3000);
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

async function createApp() {
  loadEnvLocal();
  const db = getDb();
  await ensureDefaultMerchantAndSeed(db);

  const app = express();
  app.set('trust proxy', 1);

  // Core security headers (iframe-compatible; avoids X-Frame-Options blocking AI Studio preview)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
  });

  app.use(
    express.json({
      limit: '1mb',
      verify: (req: any, _res, buf) => {
        req.rawBody = buf.toString('utf8');
      },
    })
  );
  app.use(cookieParser());

  // Health probe for load balancers
  app.get('/api/health', async (_req, res) => {
    const dbHealth = await db.healthCheck();
    res.status(dbHealth.connected ? 200 : 503).json({
      service: 'xorvila-pay',
      version: '1.0.0',
      status: dbHealth.connected ? 'ok' : 'degraded',
      database: dbHealth,
      timestamp: new Date().toISOString(),
    });
  });

  // Mount API routes
  app.use('/api/auth', authRouter);
  app.use('/api', publicV1Router);
  app.use('/api', fundsWalletRouter);
  app.use('/api/admin', adminRouter);

  // 404 handler for unknown API paths
  app.use('/api', (_req, res) => {
    res.status(404).json({ success: false, error: 'API endpoint not found' });
  });

  // Frontend delivery: Vite dev middleware in development, static dist/ in production
  const distDir = path.resolve(process.cwd(), 'dist');
  if (!IS_PRODUCTION) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return app;
}

async function startServer() {
  const app = await createApp();
  const supervisor = getWorkerSupervisor();
  supervisor.startAll();

  const server = app.listen(PORT, '0.0.0.0', () => {
    logStructured('info', 'server', `Xorvila Pay server listening on http://0.0.0.0:${PORT}`, {
      mode: IS_PRODUCTION ? 'production' : 'development',
      dbEngine: getDb().engine,
    });
  });

  const shutdown = (signal: string) => {
    logStructured('info', 'server', `Received ${signal}; shutting down Xorvila Pay gracefully`);
    supervisor.stopAll();
    server.close(() => {
      getDb().close();
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startServer().catch((err) => {
  logStructured('error', 'server', 'Failed to start Xorvila Pay server', { error: err?.message });
  process.exit(1);
});
