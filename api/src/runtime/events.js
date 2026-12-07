// src/runtime/events.js
// Turn events feed the learning pipeline (step 4): intent, confidence, tools,
// outcome. Redis stream per tenant when configured, else a small ring buffer.
import { getRedis, tkey } from './redis.js';

const ring = [];
const RING_MAX = 500;

export async function emitTurnEvent(ev) {
  const event = { ts: Date.now(), ...ev };
  const redis = await getRedis().catch(() => null);
  if (redis && event.tenant_id) {
    await redis.xAdd(tkey(event.tenant_id, 'events', 'turns'), '*', { json: JSON.stringify(event) },
      { TRIM: { strategy: 'MAXLEN', strategyModifier: '~', threshold: 10_000 } });
    return;
  }
  ring.push(event);
  if (ring.length > RING_MAX) ring.shift();
}

export async function recentTurnEvents(tenantId, limit = 50) {
  const redis = await getRedis().catch(() => null);
  if (redis) {
    const rows = await redis.xRevRange(tkey(tenantId, 'events', 'turns'), '+', '-', { COUNT: limit });
    return rows.map((r) => JSON.parse(r.message.json));
  }
  return ring.filter((e) => e.tenant_id === tenantId).slice(-limit).reverse();
}
