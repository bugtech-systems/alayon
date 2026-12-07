// src/runtime/cache.js
// Small read-through cache for per-tenant config (settings, active intents).
// Turns used to load both from Postgres on every message.
import { getRedis, tkey } from './redis.js';

const mem = new Map(); // key -> { exp, json }

export async function cached(tenantId, name, ttlSec, loader) {
  const key = tkey(tenantId, 'cache', name);
  const redis = await getRedis().catch(() => null);
  if (redis) {
    const hit = await redis.get(key).catch(() => null);
    if (hit) return JSON.parse(hit);
    const value = await loader();
    await redis.set(key, JSON.stringify(value), { EX: ttlSec }).catch(() => {});
    return value;
  }
  const hit = mem.get(key);
  if (hit && hit.exp > Date.now()) return JSON.parse(hit.json);
  const value = await loader();
  mem.set(key, { exp: Date.now() + ttlSec * 1000, json: JSON.stringify(value) });
  return value;
}

/** Drop every cached entry for a tenant (after settings/intents/models change). */
export async function invalidateTenant(tenantId) {
  const prefix = tkey(tenantId, 'cache', '');
  for (const k of mem.keys()) if (k.startsWith(prefix)) mem.delete(k);
  const redis = await getRedis().catch(() => null);
  if (!redis) return;
  const keys = [];
  for await (const batch of redis.scanIterator({ MATCH: `${prefix}*`, COUNT: 100 })) {
    keys.push(...(Array.isArray(batch) ? batch : [batch]));
  }
  if (keys.length) await redis.del(keys);
}
