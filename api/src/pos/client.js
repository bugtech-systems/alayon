// src/pos/client.js
// REST client for the Alayon POS API (apps/api in the alayon-pos repo).
//
// The AI platform does not read or write POS tables directly. Business data
// (customers, products and prices, refill/laundry jobs, recurring deliveries,
// balances, bottles held, payment methods, sales) comes from the POS API, so
// the POS permissions and the shared business rules (pricing, totals, stock,
// deposits) apply to everything the agent does.
//
// The agent signs in as a POS user (POS_EMAIL + POS_PASSWORD or POS_PIN) into
// one store. Each AI tenant maps to a POS store: POS_TENANT_STORES is a JSON
// object { "<tenant id>": "<POS store id>" }; tenants not in it use POS_STORE_ID.
'use strict';

import { existsSync } from 'node:fs';
import { currentTenant } from '../db.js';
import { log } from '../logger.js';
import { config } from '../config.js';
import { traceStep } from '../tools/toolLog.js';

const env = process.env;

/**
 * The POS API URL as this process can reach it. Inside a container, "localhost" is the container
 * itself, never the POS on the host: a localhost URL (handy when the API runs on the host) is
 * read as host.docker.internal, which docker-compose.yml maps to the host. POS_API_URL_NO_REWRITE=1
 * keeps the URL as written.
 */
export function posBaseUrl(raw = env.POS_API_URL, { inContainer = existsSync('/.dockerenv') } = {}) {
  const url = String(raw || '').replace(/\/+$/, '');
  if (!url || !inContainer || env.POS_API_URL_NO_REWRITE === '1') return url;
  return url.replace(/^(https?:\/\/)(localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i, '$1host.docker.internal');
}

export const posConfig = {
  baseUrl: posBaseUrl(),
  email: env.POS_EMAIL || '',
  password: env.POS_PASSWORD || '',
  pin: env.POS_PIN || '',
  defaultStoreId: env.POS_STORE_ID || '',
  tenantStores: parseJson(env.POS_TENANT_STORES, {}),
  timeoutMs: Number(env.POS_TIMEOUT_MS || 15000),
  cacheTtlMs: Number(env.POS_CACHE_TTL_MS || 30000),
};

function parseJson(text, fallback) {
  if (!text) return fallback;
  try { return JSON.parse(text); } catch {
    log.warn('[pos] POS_TENANT_STORES is not valid JSON; ignoring it');
    return fallback;
  }
}

/** True when the POS connection is configured (the POS-backed tools are on). */
export function posEnabled() {
  return Boolean(posConfig.baseUrl && posConfig.email && (posConfig.password || posConfig.pin));
}

/* Tenants mapped to POS stores in the AI database (tenants.settings.pos_store_id),
 * loaded by src/pos/tenants.js at startup and after a store is provisioned. */
const dbTenantStores = new Map();
const dbTenantTypes = new Map(); // tenant id -> POS business type (WATER_REFILLING, RESTAURANT, ...)
export function setTenantStores(entries) {
  dbTenantStores.clear();
  dbTenantTypes.clear();
  for (const [tenantId, storeId, businessType] of entries) setTenantStore(tenantId, storeId, businessType);
}
export function setTenantStore(tenantId, storeId, businessType = null) {
  if (!tenantId || !storeId) return;
  dbTenantStores.set(tenantId, storeId);
  if (businessType) dbTenantTypes.set(tenantId, String(businessType).toUpperCase());
}

/**
 * The POS store a tenant's agent works in: POS_TENANT_STORES, then the mapping in the AI
 * database, then POS_STORE_ID for the default tenant only. Another tenant with no mapping
 * gets null (requests fail) rather than silently reading or writing the default store.
 */
export function storeIdForTenant(tenantId = currentTenant()) {
  return posConfig.tenantStores[tenantId]
    || dbTenantStores.get(tenantId)
    || (tenantId === config.defaultTenantId ? posConfig.defaultStoreId : null)
    || null;
}

/**
 * The POS business type of a tenant's store, as the POS reports it (ADR 0003): the type saved
 * on the tenant, else the type of the store the agent is signed into. Null until either is known.
 */
export function businessTypeForTenant(tenantId = currentTenant()) {
  if (dbTenantTypes.has(tenantId)) return dbTenantTypes.get(tenantId);
  const storeId = storeIdForTenant(tenantId);
  const type = storeId ? sessions.get(storeId)?.merchant?.businessType : null;
  return type ? String(type).toUpperCase() : null;
}

export function tenantForStore(storeId) {
  if (!storeId) return null;
  for (const [t, s] of Object.entries(posConfig.tenantStores)) if (s === storeId) return t;
  for (const [t, s] of dbTenantStores) if (s === storeId) return t;
  if (storeId === posConfig.defaultStoreId) return config.defaultTenantId;
  return null;
}

export class PosError extends Error {
  constructor(message, { status = 0, code = 'POS_ERROR', details = null } = {}) {
    super(message);
    this.name = 'PosError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/* ── Sessions: one access token per POS store ─────────────────── */

const sessions = new Map(); // storeId|'' -> { token, expiresAt, merchant, permissions, refreshToken, pending }

/* Per-store agent sign-ins (src/pos/agentAccounts.js): the store's own AI staff account. A store
 * without one uses the shared POS_EMAIL account, which only opens stores of its own business. */
const storeCredentials = new Map(); // storeId -> { email, password }
/** Set (or clear) a store's agent sign-in. Returns true when it changed. */
export function setStoreCredentials(storeId, creds) {
  if (!storeId) return false;
  const cur = storeCredentials.get(storeId);
  const next = creds?.email && creds?.password ? { email: creds.email, password: creds.password } : null;
  if (cur?.email === next?.email && cur?.password === next?.password) return false;
  if (next) storeCredentials.set(storeId, next); else storeCredentials.delete(storeId);
  sessions.delete(storeId); // the next call signs in with the new account
  return true;
}
/** 'store' when the store has its own agent account, else 'shared'. */
export const agentAccountKind = (storeId = storeIdForTenant()) => (storeCredentials.has(storeId) ? 'store' : 'shared');

/** A POS path for the Tool log, with phone-like numbers in it masked. */
const logPath = (path) => String(path).replace(/\d{7,}/g, (d) => d.slice(0, 2) + '*'.repeat(d.length - 4) + d.slice(-2));

async function rawFetch(path, { method = 'GET', body, token } = {}) {
  const t0 = Date.now();
  try {
    const data = await rawFetchOnce(path, { method, body, token });
    traceStep('pos', { method, path: logPath(path), status: 200, ms: Date.now() - t0,
      ...(Array.isArray(data) ? { rows: data.length } : Array.isArray(data?.items) ? { rows: data.items.length } : {}) });
    return data;
  } catch (e) {
    traceStep('pos', { method, path: logPath(path), status: e?.status ?? null, ms: Date.now() - t0, error: e?.message || String(e), code: e?.code ?? null });
    throw e;
  }
}

async function rawFetchOnce(path, { method = 'GET', body, token } = {}) {
  if (!posConfig.baseUrl) throw new PosError('POS_API_URL is not set', { code: 'POS_NOT_CONFIGURED' });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), posConfig.timeoutMs);
  let res;
  try {
    res = await fetch(`${posConfig.baseUrl}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
  } catch (e) {
    const reason = e?.name === 'AbortError' ? `timed out after ${posConfig.timeoutMs} ms` : e?.message;
    throw new PosError(`POS API unreachable (${reason})`, { code: 'POS_UNREACHABLE' });
  } finally {
    clearTimeout(timer);
  }
  let json = null;
  try { json = await res.json(); } catch { /* non-JSON body */ }
  if (!res.ok || json?.error) {
    const err = json?.error || {};
    throw new PosError(err.message || `POS API ${method} ${path} failed (${res.status})`, {
      status: res.status,
      code: err.code || `HTTP_${res.status}`,
      details: err.details ?? null,
    });
  }
  return json?.data ?? json;
}

/** PosError codes that mean the store's agent sign-in is missing or broken (not a missing permission). */
export const ACCOUNT_CODES = new Set(['POS_STORE_MISMATCH', 'POS_AGENT_ACCOUNT', 'POS_STORE_UNMAPPED']);

export const NO_AGENT_ACCOUNT_MESSAGE =
  "this store's AI assistant has no POS account yet. The store owner or an admin signs in to the Studio once with their POS account to connect it";

async function login(storeId) {
  const own = storeId ? storeCredentials.get(storeId) : null;
  const body = own
    ? { email: own.email, password: own.password }
    : { email: posConfig.email, ...(posConfig.password ? { password: posConfig.password } : { pin: posConfig.pin }) };
  if (storeId) body.storeId = storeId;
  let data;
  try {
    data = await rawFetch('/auth/login', { method: 'POST', body });
  } catch (e) {
    // The store's own account was removed or its password changed in the POS.
    if (own && e instanceof PosError && (e.status === 401 || e.status === 403)) {
      throw new PosError(`the store's AI POS account could not sign in (${e.message}). ${NO_AGENT_ACCOUNT_MESSAGE}`,
        { status: 403, code: 'POS_AGENT_ACCOUNT', details: { store_id: storeId } });
    }
    throw e;
  }
  const token = data?.tokens?.accessToken;
  if (!token) throw new PosError('POS login returned no access token', { code: 'POS_AUTH' });
  // The POS opens another store when the one asked for is not allowed for this user.
  // Acting there would read or write the wrong store's customers, so refuse.
  if (storeId && data.merchant?.id !== storeId) {
    if (data.tokens?.refreshToken) rawFetchOnce('/auth/logout', { method: 'POST', body: { refreshToken: data.tokens.refreshToken } }).catch(() => {});
    throw new PosError(own ? `the store's AI POS account cannot open store ${storeId}. ${NO_AGENT_ACCOUNT_MESSAGE}` : NO_AGENT_ACCOUNT_MESSAGE,
      { status: 403, code: 'POS_STORE_MISMATCH', details: { store_id: storeId, opened: data.merchant?.slug || null } });
  }
  const expiresAt = Date.parse(data.tokens.accessTokenExpiresAt || '') || (Date.now() + 10 * 60_000);
  const session = {
    token,
    // Renew a minute early so a request never goes out with a token about to lapse.
    expiresAt: expiresAt - 60_000,
    merchant: data.merchant || null,
    permissions: new Set(data.permissions || []),
  };
  log.info('[pos] signed in', session.merchant?.slug || storeId || '(default store)', own ? '(store agent account)' : '(shared account)');
  return session;
}

async function sessionFor(storeId, { force = false } = {}) {
  const key = storeId || '';
  const cur = sessions.get(key);
  if (!force && cur?.token && cur.expiresAt > Date.now()) return cur;
  if (cur?.pending) return cur.pending;
  const pending = login(storeId).then((s) => { sessions.set(key, s); return s; })
    .catch((e) => { sessions.delete(key); throw e; });
  sessions.set(key, { ...(cur || {}), pending });
  return pending;
}

/** Calls the POS API as the agent's POS user, in the current tenant's store. Retries once on 401. */
export async function posRequest(path, { method = 'GET', body, storeId = storeIdForTenant() } = {}) {
  if (!storeId) {
    throw new PosError(`no POS store is linked to AI tenant ${currentTenant()}`, { status: 409, code: 'POS_STORE_UNMAPPED' });
  }
  let s = await sessionFor(storeId);
  try {
    return await rawFetch(path, { method, body, token: s.token });
  } catch (e) {
    if (e instanceof PosError && e.status === 401) {
      s = await sessionFor(storeId, { force: true });
      return rawFetch(path, { method, body, token: s.token });
    }
    throw e;
  }
}

export const posGet = (path, opts) => posRequest(path, { ...opts, method: 'GET' });
export const posPost = (path, body, opts) => posRequest(path, { ...opts, method: 'POST', body });
export const posPatch = (path, body, opts) => posRequest(path, { ...opts, method: 'PATCH', body });

/** The store the agent is signed into (slug, name, businessType) and its permissions. */
export async function posStore(storeId = storeIdForTenant()) {
  if (!storeId) throw new PosError(`no POS store is linked to AI tenant ${currentTenant()}`, { status: 409, code: 'POS_STORE_UNMAPPED' });
  const s = await sessionFor(storeId);
  return { merchant: s.merchant, permissions: [...(s.permissions || [])] };
}

/* ── Small read cache (catalog, customer list) ───────────────── */

const cache = new Map();

export async function cached(key, fn, ttlMs = posConfig.cacheTtlMs) {
  const k = `${storeIdForTenant() || ''}|${key}`;
  const hit = cache.get(k);
  if (hit && hit.at + ttlMs > Date.now()) return hit.value;
  const value = await fn();
  cache.set(k, { at: Date.now(), value });
  return value;
}

export function invalidate(prefix = '') {
  const storePrefix = `${storeIdForTenant() || ''}|${prefix}`;
  for (const k of cache.keys()) if (k.startsWith(storePrefix)) cache.delete(k);
}

/** Health check for /api/health and the studio: reachable, signed in, which store. */
export async function posHealth() {
  if (!posEnabled()) return { enabled: false };
  try {
    const store = await posStore();
    return {
      enabled: true,
      ok: true,
      agent_account: agentAccountKind(),
      store: store.merchant ? { id: store.merchant.id, slug: store.merchant.slug, name: store.merchant.name, type: store.merchant.businessType } : null,
    };
  } catch (e) {
    return { enabled: true, ok: false, error: e.message, code: e.code };
  }
}

/**
 * Sign a person in to the POS with their own credentials (studio login).
 * Returns the POS session view: user, merchant (the store opened), stores they can open,
 * permissions. Their POS tokens are not kept: the studio issues its own token.
 */
export async function posUserLogin({ email, password, pin, storeId, keepSession = false }) {
  const body = { email, ...(password ? { password } : { pin }) };
  if (storeId) body.storeId = storeId;
  const data = await rawFetch('/auth/login', { method: 'POST', body });
  if (!data?.user?.id || !data?.merchant?.id) throw new PosError('POS login returned no user', { code: 'POS_AUTH' });
  // keepSession: the caller uses the session briefly (setting up the store's agent account)
  // and signs it out itself with posLogout.
  if (keepSession) {
    return { user: data.user, merchant: data.merchant, stores: data.stores || [], permissions: data.permissions || [], tokens: data.tokens || null };
  }
  // Sign the POS session out again: the studio does not use it.
  if (data.tokens?.refreshToken) {
    rawFetch('/auth/logout', { method: 'POST', body: { refreshToken: data.tokens.refreshToken } }).catch(() => {});
  }
  return { user: data.user, merchant: data.merchant, stores: data.stores || [], permissions: data.permissions || [] };
}

/** Calls the POS with someone else's access token (the signed-in owner's, while setting up a store). */
export function posCallAs(token, path, { method = 'GET', body } = {}) {
  return rawFetchOnce(path, { method, body, token });
}

/** Signs a POS session out (best effort). */
export function posLogout(refreshToken) {
  if (!refreshToken) return Promise.resolve();
  return rawFetchOnce('/auth/logout', { method: 'POST', body: { refreshToken } }).catch(() => {});
}

/** Test hook: forget tokens and cached reads. */
export function resetPosClient() {
  sessions.clear();
  storeCredentials.clear();
  cache.clear();
}
