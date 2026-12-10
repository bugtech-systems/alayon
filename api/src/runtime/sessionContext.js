// src/runtime/sessionContext.js
// Hot storage for a session's context accumulator (src/langchain/turnContext.js).
// Redis holds it for 24 h after the last turn under t:{tenant}:s:{session}:ctx; without
// REDIS_URL an in-process map does (one API process in dev). Postgres keeps the durable
// copy in ai_sessions.flow_state.context, written in the same update as the turn, so a
// Redis miss (expiry, restart, another process) reads that copy instead of losing it.
import { getRedis, tkey } from './redis.js';
import { currentTenant } from '../db.js';
import { pruneAccum } from '../langchain/turnContext.js';

export const CONTEXT_TTL_S = 24 * 3600;
const MEM_CAP = 2000;
const mem = new Map(); // key -> { exp, json }

const keyOf = (sessionId) => tkey(currentTenant() || 'default', 's', sessionId, 'ctx');

async function readRaw(key) {
  const redis = await getRedis().catch(() => null);
  if (redis) {
    const hit = await redis.get(key).catch(() => null);
    return hit ? JSON.parse(hit) : null;
  }
  const hit = mem.get(key);
  if (!hit) return null;
  if (hit.exp < Date.now()) { mem.delete(key); return null; }
  return JSON.parse(hit.json);
}

/**
 * The accumulator for a session as it is now: Redis first, then the Postgres copy in
 * flow_state.context, pruned to the session's turn count and slots.
 * @returns {Promise<{ accum: object, source: 'redis'|'memory'|'postgres'|'empty' }>}
 */
export async function loadSessionContext(session) {
  if (!session?.id) return { accum: pruneAccum(null), source: 'empty' };
  let raw = null;
  let source = 'empty';
  try {
    raw = await readRaw(keyOf(session.id));
    if (raw) source = (await getRedis().catch(() => null)) ? 'redis' : 'memory';
  } catch { raw = null; }
  if (!raw && session.flow_state?.context) { raw = session.flow_state.context; source = 'postgres'; }
  return { accum: pruneAccum(raw, session.turn_count, session.slots), source };
}

/** Store the accumulator after a turn (Postgres gets its copy with the session update). */
export async function saveSessionContext(sessionId, accum) {
  if (!sessionId || !accum) return;
  const key = keyOf(sessionId);
  const json = JSON.stringify(accum);
  const redis = await getRedis().catch(() => null);
  if (redis) { await redis.set(key, json, { EX: CONTEXT_TTL_S }).catch(() => {}); return; }
  if (mem.size >= MEM_CAP) mem.delete(mem.keys().next().value);
  mem.set(key, { exp: Date.now() + CONTEXT_TTL_S * 1000, json });
}

/** Forget the hot copy (session reset, rewind); the next turn reads Postgres. */
export async function dropSessionContext(sessionId) {
  if (!sessionId) return;
  const key = keyOf(sessionId);
  mem.delete(key);
  const redis = await getRedis().catch(() => null);
  if (redis) await redis.del(key).catch(() => {});
}
