// src/pos/agentAccounts.js
// The AI agent's own POS staff account in each store.
//
// A POS user only opens stores of its own business, so the shared POS_EMAIL account cannot read
// another owner's catalog, sales or customers: the POS opens a different store and the client
// refuses it (POS_STORE_MISMATCH). When an owner or admin signs in to the Studio with their POS
// account, connectAgentAccounts() uses that sign-in, before it is signed out again, to give each
// of their stores a dedicated ADMIN staff user, "Alayon AI Assistant", with a random password.
// The password is kept AES-256-GCM encrypted in pos_agent_accounts; the POS client signs in as
// that user for the store from then on. The owner can see, deactivate or remove the account on the
// POS Staff page like any other staff member; the next Studio sign-in sets it up again.
'use strict';

import crypto from 'node:crypto';
import { pool } from '../db.js';
import { config } from '../config.js';
import { log } from '../logger.js';
import { posConfig, posCallAs, posLogout, setStoreCredentials, PosError } from './client.js';

export const AGENT_NAME = 'Alayon AI Assistant';
export const AGENT_ROLE = 'ADMIN';
const EMAIL_DOMAIN = process.env.POS_AGENT_EMAIL_DOMAIN || 'agent.alayon.store';

/** The agent's POS email in a store: one per store, stable across sign-ins. */
export const agentEmailFor = (storeId) => `ai-${String(storeId).replace(/[^a-z0-9]/gi, '').toLowerCase()}@${EMAIL_DOMAIN}`;

/* ── Secret box ──────────────────────────────────────────────── */

function key() {
  const raw = process.env.POS_AGENT_KEY || `pos-agent:${config.jwtSecret}`;
  return crypto.createHash('sha256').update(raw).digest();
}

export function seal(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const ct = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), ct.toString('base64url')].join(':');
}

/** The sealed text, or null when it cannot be opened (the key changed). */
export function open(sealed) {
  try {
    const [v, iv, tag, ct] = String(sealed).split(':');
    if (v !== 'v1') return null;
    const d = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64url'));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/* ── Stored accounts ─────────────────────────────────────────── */

const unreadable = new Set();

/**
 * Load every store's agent account into the POS client (at startup and every minute, so an account
 * set up by another API process is picked up). Accounts that cannot be opened are skipped.
 * Returns how many changed.
 */
export async function loadAgentAccounts() {
  const { rows } = await pool.query(`SELECT store_id, email, secret FROM pos_agent_accounts`);
  let changed = 0;
  for (const r of rows) {
    const password = open(r.secret);
    if (!password) {
      if (!unreadable.has(r.store_id)) log.warn('[pos] agent account for store', r.store_id, 'cannot be opened (key changed); the next owner sign-in sets it up again');
      unreadable.add(r.store_id);
      continue;
    }
    if (setStoreCredentials(r.store_id, { email: r.email, password })) changed += 1;
  }
  return changed;
}

/** Agent account facts per store for the Studio (no secrets). */
export async function listAgentAccounts() {
  const { rows } = await pool.query(
    `SELECT store_id, tenant_id, store_slug, pos_user_id, email, created_by, created_at, updated_at, last_ok_at, last_error
       FROM pos_agent_accounts ORDER BY updated_at DESC`);
  return rows;
}

async function saveAccount({ storeId, tenantId, slug, posUserId, email, password, actor }) {
  const now = Date.now();
  await pool.query(
    `INSERT INTO pos_agent_accounts (store_id, tenant_id, store_slug, pos_user_id, email, secret, created_by, created_at, updated_at, last_ok_at, last_error)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $8, NULL)
     ON CONFLICT (store_id) DO UPDATE
        SET tenant_id = COALESCE(EXCLUDED.tenant_id, pos_agent_accounts.tenant_id), store_slug = EXCLUDED.store_slug,
            pos_user_id = EXCLUDED.pos_user_id, email = EXCLUDED.email, secret = EXCLUDED.secret,
            created_by = EXCLUDED.created_by, updated_at = EXCLUDED.updated_at, last_ok_at = EXCLUDED.last_ok_at, last_error = NULL`,
    [storeId, tenantId || null, slug || null, posUserId || null, email, seal(password), actor || null, now]);
}

async function saveError(storeId, slug, message) {
  await pool.query(
    `UPDATE pos_agent_accounts SET last_error = $2, updated_at = $3 WHERE store_id = $1`,
    [storeId, String(message).slice(0, 500), Date.now()]).catch(() => {});
  log.warn('[pos] agent account for', slug || storeId, 'not set up:', message);
}

/* ── Setting one up ──────────────────────────────────────────── */

const newPassword = () => crypto.randomBytes(24).toString('base64url');
const listOf = (data) => (Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : Array.isArray(data?.users) ? data.users : []);

/**
 * Create (or reset) the agent's staff account in one store, using an owner's or admin's POS access
 * token for that store, then check that it signs in to that store. Returns { email, created }.
 * `call` is the POS call seam (tests pass a fake).
 */
export async function setUpStoreAccount({ storeId, token, call = posCallAs }) {
  const email = agentEmailFor(storeId);
  const password = newPassword();
  const staff = listOf(await call(token, '/users'));
  const existing = staff.find((u) => String(u.email || '').toLowerCase() === email);
  let posUserId;
  if (existing) {
    await call(token, `/users/${existing.id}`, { method: 'PATCH', body: { password, active: true } });
    posUserId = existing.id;
  } else {
    const created = await call(token, '/users', {
      method: 'POST',
      body: { name: AGENT_NAME, email, role: AGENT_ROLE, password, sendInvite: false },
    });
    posUserId = created?.user?.id || created?.id || null;
  }
  // Check it: the new account must open exactly this store.
  const login = await call(null, '/auth/login', { method: 'POST', body: { email, password, storeId } });
  await call(null, '/auth/logout', { method: 'POST', body: { refreshToken: login?.tokens?.refreshToken } }).catch(() => {});
  if (login?.merchant?.id !== storeId) {
    throw new PosError(`the new agent account opened ${login?.merchant?.slug || 'another store'}`, { status: 403, code: 'POS_STORE_MISMATCH' });
  }
  return { email, password, posUserId, created: !existing };
}

const OWNER_ROLES = new Set(['OWNER', 'ADMIN']);
const inFlight = new Map(); // storeId -> promise

/**
 * After an owner or admin signs in to the Studio: make sure each store they manage has its own
 * agent account. `session` is their POS sign-in ({ tokens, merchant, stores }) and is signed out
 * here when done. Returns `opened`, a promise for the store `first` (default: the session's store,
 * awaited by the sign-in; null when it needed nothing), and
 * `all`, which settles when every store is done (the rest finish in the background).
 */
export function connectAgentAccounts(session, { actor = null, first = null, tenantFor = () => null, hasAccount = () => false, call = posCallAs } = {}) {
  const accessToken = session?.tokens?.accessToken;
  const refreshToken = session?.tokens?.refreshToken;
  const openedId = session?.merchant?.id; // the store the session's token is for
  const firstId = first || openedId;      // the store the caller waits for
  const stores = (session?.stores || []).filter((s) => OWNER_ROLES.has(String(s.role || '').toUpperCase()) && s.isActive !== false);
  if (openedId && !stores.some((s) => s.id === openedId) && OWNER_ROLES.has(String(session?.user?.role || '').toUpperCase())) {
    stores.unshift({ ...session.merchant, role: session.user.role });
  }
  const todo = stores
    .filter((s) => s.id !== posConfig.defaultStoreId && !hasAccount(s.id))
    .sort((a, b) => Number(b.id === firstId) - Number(a.id === firstId));

  if (!accessToken || !todo.length) {
    const done = (refreshToken ? posLogout(refreshToken) : Promise.resolve()).then(() => []);
    return { opened: Promise.resolve(null), all: done };
  }

  const results = [];
  let openedDone;
  const opened = new Promise((resolve) => { openedDone = resolve; });
  if (!todo.some((s) => s.id === firstId)) openedDone(null);
  const all = (async () => {
    for (const store of todo) {
      if (inFlight.has(store.id)) { await inFlight.get(store.id).catch(() => {}); continue; }
      const job = (async () => {
        const token = store.id === openedId
          ? accessToken
          : (await call(accessToken, '/auth/switch-store', { method: 'POST', body: { storeId: store.id } }))?.accessToken;
        if (!token) throw new PosError('the POS did not open the store', { code: 'POS_AUTH' });
        const acct = await setUpStoreAccount({ storeId: store.id, token, call });
        await saveAccount({ storeId: store.id, tenantId: tenantFor(store.id), slug: store.slug, posUserId: acct.posUserId, email: acct.email, password: acct.password, actor });
        setStoreCredentials(store.id, { email: acct.email, password: acct.password });
        log.info('[pos] agent account', acct.created ? 'created' : 'reset', 'for store', store.slug || store.id);
        return { store_id: store.id, ok: true, created: acct.created };
      })();
      inFlight.set(store.id, job);
      let r;
      try { r = await job; } catch (e) {
        await saveError(store.id, store.slug, e.message || String(e));
        r = { store_id: store.id, ok: false, error: e.message || String(e) };
      } finally { inFlight.delete(store.id); }
      results.push(r);
      if (store.id === firstId) openedDone(r);
    }
    openedDone(null);
    await (refreshToken ? posLogout(refreshToken) : Promise.resolve());
    return results;
  })();
  return { opened, all };
}
