// src/runtime/redis.js
// Optional Redis connection. With REDIS_URL unset the runtime helpers fall
// back to in-process memory, which is fine for one API process in dev.
import { createClient } from 'redis';
import { config } from '../config.js';
import { log } from '../logger.js';

let client = null;
let connecting = null;

export function redisEnabled() {
  return !!config.redisUrl;
}

/** Shared node-redis client, or null when Redis is not configured. */
export async function getRedis() {
  if (!config.redisUrl) return null;
  if (client?.isReady) return client;
  if (!connecting) {
    const c = createClient({ url: config.redisUrl });
    c.on('error', (e) => log.warn('[redis]', e.message));
    connecting = c.connect().then(() => { client = c; return c; }).finally(() => { connecting = null; });
  }
  return connecting;
}

export async function closeRedis() {
  if (client) { await client.quit().catch(() => {}); client = null; }
}

/** Tenant-first key so one tenant's keys can never collide with another's. */
export const tkey = (tenantId, ...parts) => `t:${tenantId}:${parts.join(':')}`;
