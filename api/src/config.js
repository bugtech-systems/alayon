import 'dotenv/config';
import crypto from 'node:crypto';

const isProd = process.env.NODE_ENV === 'production';

function required(name) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set. Add it to your .env file (see .env.example).`);
  return v;
}

const OLLAMA_URL = (process.env.OLLAMA_BASE_URL || process.env.OLLAMA_HOST || 'http://127.0.0.1:11434').replace(/\/$/, '');

function jwtSecret() {
  const v = process.env.JWT_SECRET;
  if (v && v.length >= 32) return v;
  if (isProd) throw new Error('JWT_SECRET must be set (32+ characters) in production.');
  console.warn('[config] JWT_SECRET is not set or too short; using a random per-boot secret. Logins will reset on restart.');
  return crypto.randomBytes(48).toString('base64url');
}

export const config = {
  port: Number(process.env.PORT || 3200),
  nodeEnv: process.env.NODE_ENV || 'development',
  // No password default: production must set DATABASE_URL; dev falls back to a local trust login.
  databaseUrl: isProd ? required('DATABASE_URL') : (process.env.DATABASE_URL || 'postgres://postgres@127.0.0.1:5432/water-refill'),
  ollamaBaseUrl: OLLAMA_URL,
  chatModel: process.env.CHAT_MODEL || 'qwen2.5:7b',
  fallbackModel: process.env.FALLBACK_MODEL || 'qwen2.5:7b',
  embedModel: process.env.EMBED_MODEL || 'nomic-embed-text',
  embedDim: 768,
  ollama: {
    host: OLLAMA_URL,
    chatModel: process.env.OLLAMA_CHAT_MODEL || 'qwen2.5:7b-instruct',
    embedModel: process.env.OLLAMA_EMBED_MODEL || 'nomic-embed-text',
    chatTimeoutMs: parseInt(process.env.OLLAMA_CHAT_TIMEOUT_MS || '60000', 10),
    embedTimeoutMs: parseInt(process.env.OLLAMA_EMBED_TIMEOUT_MS || '60000', 10),
  },
  classifyModel: process.env.CLASSIFY_MODEL || 'qwen2.5:7b-instruct',
  composeModel: process.env.COMPOSE_MODEL || 'qwen2.5:7b-instruct',
  temperature: 0.15,
  trace: { verbose: process.env.TRACE_VERBOSE === '1' },
  guardrails: { maxRepeatLookback: 6 },
  auth: {
    jwtSecret: jwtSecret(),
    tokenTtlSec: Number(process.env.JWT_TTL_SEC || 12 * 3600),
    // Shared secret the GSM worker sends as a Bearer token. Unset = GSM calls are refused.
    serviceToken: process.env.SERVICE_TOKEN && process.env.SERVICE_TOKEN.length >= 32 ? process.env.SERVICE_TOKEN : null,
  },
  // Tenant used by scripts/timers and by the GSM service token until modems map to tenants.
  defaultTenantId: process.env.DEFAULT_TENANT_ID || 'tnt_alayon',
  // Optional. Unset = in-process locks/cache (one API process only).
  redisUrl: process.env.REDIS_URL || null,
  rateLimitPerMin: Number(process.env.RATE_LIMIT_PER_MIN || 600),
  rag: {
    neighbors: 6,
    minScore: 0.30,
    structuredLimit: 8,
  },
};