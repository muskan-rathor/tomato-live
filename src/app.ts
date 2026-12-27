import express from 'express';
import { fileURLToPath } from 'node:url';
import swaggerUi from 'swagger-ui-express';
import { pool } from './lib/db.js';
import { errorHandler, notFoundHandler } from './lib/errors.js';
import { redis } from './lib/redis.js';
import { newId } from './lib/util.js';
import { authRoutes } from './modules/auth.js';
import { evalRoutes } from './modules/evalHooks.js';
import { opsRoutes } from './modules/ops.js';
import { orderRoutes } from './modules/orders.js';
import { paymentRoutes } from './modules/payments.js';
import { riderRoutes } from './modules/riders.js';
import { supportRoutes } from './modules/support.js';
import { trackOrder } from './modules/tracking.js';
import { openapi } from './openapi.js';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.locals.requestId = newId('req');
    res.setHeader('X-Request-Id', res.locals.requestId);
    next();
  });

  const dir = (path: string) => express.static(fileURLToPath(new URL(`../${path}`, import.meta.url)), { maxAge: '1h' });
  app.use(dir('public')); // the demo page, plain files without a build step
  app.use('/vendor/leaflet', dir('node_modules/leaflet/dist'));
  app.use('/vendor/archivo', dir('node_modules/@fontsource-variable/archivo/files'));
  app.get('/health', (_req, res) => { res.json({ ok: true }); }); // no database call, so uptime pings let it suspend
  app.get('/ready', async (_req, res) => {
    const [db, cache] = await Promise.allSettled([pool.query('SELECT 1'), redis.ping()]);
    const ok = db.status === 'fulfilled' && cache.status === 'fulfilled';
    res.status(ok ? 200 : 503).json({ ok, postgres: db.status === 'fulfilled', redis: cache.status === 'fulfilled' });
  });
  app.get('/openapi.json', (_req, res) => { res.json(openapi); });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openapi, { customSiteTitle: 'Tomato Live API' }));

  app.use('/api/payments', paymentRoutes); // before express.json: it needs the raw body
  app.use(express.json({ limit: '100kb' }));
  app.use('/api/auth', authRoutes);
  app.get('/api/orders/:id/track', trackOrder);
  app.use('/api/orders', orderRoutes);
  app.use('/api/riders', riderRoutes);
  app.use('/api/support', supportRoutes);
  app.use('/api/ops', opsRoutes);
  app.use('/api/eval', evalRoutes);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
