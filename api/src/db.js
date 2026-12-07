import pg from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from './config.js';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => {
  console.error('[pg] idle client error:', err.message);
});

/* ── Tenant context ──────────────────────────────────────────────
 * Every query runs inside a transaction that first sets the
 * transaction-local `app.tenant_id`, which the RLS policies read
 * (see migrations/m002_tenancy.sql). The tenant comes from the caller's
 * token via withTenant(); code outside a request (scripts, timers) falls
 * back to config.defaultTenantId.
 */
const tenantStore = new AsyncLocalStorage();
const TENANT_RE = /^[a-z0-9_-]{3,64}$/;

export function withTenant(tenantId, fn) {
  if (!TENANT_RE.test(String(tenantId || ''))) throw new Error(`invalid tenant id: ${tenantId}`);
  return tenantStore.run({ tenantId }, fn);
}

export function currentTenant() {
  return tenantStore.getStore()?.tenantId || config.defaultTenantId;
}

async function setTenant(client) {
  const tenantId = currentTenant();
  if (!TENANT_RE.test(tenantId)) throw new Error('no tenant in context');
  await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
}

/** Full pg result, tenant-scoped. */
export async function query(text, params = []) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await setTenant(client);
    const res = await client.query(text, params);
    await client.query('COMMIT');
    return res;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function q(text, params = []) {
  return (await query(text, params)).rows;
}

export async function one(text, params = []) {
  const rows = await q(text, params);
  return rows[0] || null;
}

export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await setTenant(client);
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export const nowMs = () => Date.now();

export function newId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}
