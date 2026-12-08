// src/app.js — builds the Express app without listening, so tests can mount it.
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { config } from './config.js';
import { log } from './logger.js';
import { apiRouter } from './routes/index.js';
import trainRouter from './routes/train.js';
import { authRouter } from './routes/auth.js';
import { requireAuth, routePolicy, tenantContext } from './auth/middleware.js';
import { RedisStore } from 'rate-limit-redis';
import { getRedis } from './runtime/redis.js';
import { invalidateTenant } from './runtime/cache.js';
import { recentTurnEvents } from './runtime/events.js';
import { mcpExpressHandler } from './mcp/server.js';
import { withCustomTools } from './tools/custom.js';

/* Writes to these paths change what a turn loads, so drop the tenant cache. */
const CONFIG_PATHS = /^\/(settings|scopes|kinds|intents|models|training|learning)(\/|$)/;

const alwaysAllowed = [
  'http://localhost:3000',
  'http://localhost:3100',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3100',
  'https://alayon.store',
  'https://www.alayon.store',
  'https://api.alayon.store',
];

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  const extraOrigins = (process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const allowedOrigins = new Set([...alwaysAllowed, ...extraOrigins]);

  app.use(helmet());
  app.use(cors({
    origin(origin, cb) {
      if (!origin || allowedOrigins.has(origin)) return cb(null, true);
      log.warn('[cors] blocked origin', origin);
      // 403, not a 500 "internal error": a missing CORS_ORIGINS entry should be obvious.
      return cb(Object.assign(new Error(`CORS: origin "${origin}" not allowed`), { status: 403 }));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    exposedHeaders: ['Content-Length'],
    maxAge: 86400,
  }));
  app.use(express.json({ limit: '2mb' }));
  app.use((req, _res, next) => { req.id = Math.random().toString(36).slice(2, 10); next(); });

  // Public: liveness only (no DB/model details) and login.
  app.get('/health', (_req, res) => res.json({ ok: true, ts: Date.now() }));
  app.get('/api/health/live', (_req, res) => res.json({ ok: true, ts: Date.now() }));
  app.use('/api', authRouter);

  // Everything else under /api needs a token.
  app.use('/api', rateLimit({
    windowMs: 60_000,
    limit: config.rateLimitPerMin,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    // Shared across API processes when Redis is configured.
    ...(config.redisUrl ? {
      store: new RedisStore({
        prefix: 'rl:api:',
        sendCommand: async (...args) => (await getRedis()).sendCommand(args),
      }),
    } : {}),
  }));
  app.use('/api', requireAuth, routePolicy, tenantContext);
  app.use('/api', (req, _res, next) => {
    if (!/^\/(tools|intents|learning|memory|playground\/probe)(\/|$)/.test(req.path)) return next();
    return withCustomTools(next).catch(next);
  });
  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET' && CONFIG_PATHS.test(req.path)) {
      const tenantId = req.user.tenant_id;
      res.on('finish', () => { if (res.statusCode < 400) invalidateTenant(tenantId).catch(() => {}); });
    }
    next();
  });
  app.get('/api/events/turns', async (req, res, next) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 50, 500);
      res.json({ ok: true, events: await recentTurnEvents(req.user.tenant_id, limit) });
    } catch (e) { next(e); }
  });
  app.use('/api', apiRouter);
  app.use('/api', trainRouter);

  // MCP tool server (Streamable HTTP, stateless). Same login token as the API.
  const mcp = mcpExpressHandler();
  app.all('/mcp', rateLimit({ windowMs: 60_000, limit: config.rateLimitPerMin, standardHeaders: 'draft-7', legacyHeaders: false }),
    requireAuth, tenantContext, mcp);

  app.use((req, res) => res.status(404).json({ error: 'not found', path: req.originalUrl }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err?.name === 'ZodError') {
      return res.status(400).json({
        error: 'validation failed',
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    const status = err.status || err.statusCode || 500;
    log.error('[unhandled]', req.id, req.originalUrl, err?.message);
    res.status(status).json({ error: status >= 500 ? 'internal error' : err.message, reqId: req.id });
  });

  return app;
}
