// src/runtime/locks.js
// Per-contact turn lock. Two SMS from the same number are handled one after
// the other, so the second turn sees the session the first one wrote.
import crypto from 'node:crypto';
import { getRedis } from './redis.js';

const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
const RENEW = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;

const local = new Map(); // key -> tail promise (in-process fallback)

export class LockTimeoutError extends Error {
  constructor(key) { super(`timed out waiting for turn lock ${key}`); this.code = 'lock_timeout'; }
}

/**
 * Run fn while holding the lock for `key`.
 * @param {string} key      e.g. "tnt_alayon:09171234567"
 * @param {Function} fn
 * @param {object} [o]
 * @param {number} [o.ttlMs=90000]   lock lease; renewed while fn runs
 * @param {number} [o.waitMs=120000] how long a second turn waits
 */
export async function withContactLock(key, fn, { ttlMs = 90_000, waitMs = 120_000 } = {}) {
  const redis = await getRedis().catch(() => null);
  if (!redis) return withLocalLock(key, fn);

  const rkey = `lock:turn:${key}`;
  const token = crypto.randomUUID();
  const deadline = Date.now() + waitMs;
  let delay = 25;
  // eslint-disable-next-line no-await-in-loop
  while (!(await redis.set(rkey, token, { NX: true, PX: ttlMs }))) {
    if (Date.now() > deadline) throw new LockTimeoutError(key);
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 400);
  }
  const renew = setInterval(() => {
    redis.eval(RENEW, { keys: [rkey], arguments: [token, String(ttlMs)] }).catch(() => {});
  }, Math.floor(ttlMs / 3));
  try {
    return await fn();
  } finally {
    clearInterval(renew);
    await redis.eval(RELEASE, { keys: [rkey], arguments: [token] }).catch(() => {});
  }
}

async function withLocalLock(key, fn) {
  const prev = local.get(key) || Promise.resolve();
  let release;
  const mine = new Promise((r) => { release = r; });
  const tail = prev.then(() => mine);
  local.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (local.get(key) === tail) local.delete(key);
  }
}

/**
 * Every key a Turn of this session can be locked under: turn.js locks on the contact number,
 * else the session id, else the conversation id, whichever its caller has. Sorted, so two edits
 * take them in the same order.
 */
export function sessionLockKeys(tenant, session) {
  return [...new Set([session?.contact_number, session?.id, session?.conversation_id].filter(Boolean).map(String))]
    .sort().map((k) => `${tenant}:${k}`);
}

/** Run fn while no Turn (and no other edit) of this session can run. */
export async function withSessionLock(tenant, session, fn, opts) {
  const keys = sessionLockKeys(tenant, session);
  const run = (i) => (i >= keys.length ? fn() : withContactLock(keys[i], () => run(i + 1), opts));
  return run(0);
}
