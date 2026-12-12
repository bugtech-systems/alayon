// src/routes/posConnection.js
// The open store's link to the Alayon POS: which POS account its agent signs in with, and a way to
// connect it without signing out of the Studio (src/pos/agentAccounts.js).
//   GET  /pos/connection   the account kind, its last setup result, and a live sign-in check
//   POST /pos/connection   { email, password | pin } of the store's POS owner or admin: creates or
//                          resets the store's agent account (and those of their other stores)
'use strict';

import { Router } from 'express';
import { z } from 'zod';
import { pool, currentTenant } from '../db.js';
import { log } from '../logger.js';
import { ADMIN_ROLES } from '../auth/middleware.js';
import {
  posEnabled, posStore, posUserLogin, posLogout, storeIdForTenant, tenantForStore, agentAccountKind, PosError,
} from '../pos/client.js';
import { connectAgentAccounts, agentEmailFor } from '../pos/agentAccounts.js';

export const posConnectionRouter = Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const adminOnly = (req, res, next) => (ADMIN_ROLES.includes(req.user?.role) ? next() : res.status(403).json({ ok: false, error: 'forbidden' }));

async function state() {
  const storeId = storeIdForTenant();
  if (!posEnabled()) return { ok: true, enabled: false, store_id: storeId };
  const row = storeId
    ? (await pool.query(`SELECT email, last_ok_at, last_error, updated_at FROM pos_agent_accounts WHERE store_id = $1`, [storeId])).rows[0]
    : null;
  let check;
  try {
    const s = await posStore(storeId);
    check = { ok: true, store: s.merchant ? { slug: s.merchant.slug, name: s.merchant.name, type: s.merchant.businessType } : null };
  } catch (e) {
    check = { ok: false, code: e.code || null, error: e.message };
  }
  return {
    ok: true,
    enabled: true,
    tenant_id: currentTenant(),
    store_id: storeId,
    account: storeId ? agentAccountKind(storeId) : null,
    agent_email: row?.email || (storeId ? agentEmailFor(storeId) : null),
    last_ok_at: row?.last_ok_at ? Number(row.last_ok_at) : null,
    last_error: row?.last_error || null,
    check,
  };
}

posConnectionRouter.get('/pos/connection', adminOnly, wrap(async (_req, res) => res.json(await state())));

const ConnectBody = z.object({
  email: z.string().email().max(200),
  password: z.string().min(1).max(128).optional(),
  pin: z.string().regex(/^\d{4,8}$/).optional(),
}).refine((b) => b.password || b.pin, { message: 'password or pin is required' });

posConnectionRouter.post('/pos/connection', adminOnly, wrap(async (req, res) => {
  if (!posEnabled()) return res.status(404).json({ ok: false, error: 'the POS is not configured on this server' });
  const body = ConnectBody.safeParse(req.body || {});
  if (!body.success) return res.status(400).json({ ok: false, error: 'POS email and password (or PIN) are required' });
  const storeId = storeIdForTenant();
  if (!storeId) return res.status(409).json({ ok: false, error: 'this store is not linked to a POS store' });

  // Wrong POS credentials answer 422, not 401: a 401 would sign the person out of the Studio.
  let pos;
  try {
    pos = await posUserLogin({ ...body.data, storeId, keepSession: true });
  } catch (e) {
    if (e instanceof PosError && [400, 401, 422].includes(e.status)) return res.status(422).json({ ok: false, error: 'invalid POS email or password' });
    if (e instanceof PosError && e.code === 'POS_UNREACHABLE') return res.status(503).json({ ok: false, error: 'the POS is not reachable' });
    throw e;
  }
  const role = String(pos.stores.find((s) => s.id === storeId)?.role || pos.user.role || '').toUpperCase();
  if (pos.merchant.id !== storeId || !['OWNER', 'ADMIN'].includes(role)) {
    posLogout(pos.tokens?.refreshToken);
    return res.status(403).json({ ok: false, error: 'that POS account is not an owner or admin of this store' });
  }

  const { opened, all } = connectAgentAccounts(pos, {
    actor: req.user.id,
    first: storeId,
    tenantFor: tenantForStore,
    // This store is set up again even when it has an account: the owner asked for it.
    hasAccount: (id) => id !== storeId && agentAccountKind(id) === 'store',
  });
  all.then((r) => log.info('[pos] connect from Studio:', r.map((x) => `${x.store_id}:${x.ok ? 'ok' : x.error}`).join(', ')))
    .catch((e) => log.warn('[pos] connect from Studio:', e.message));
  const result = await opened;
  if (result && !result.ok) return res.status(502).json({ ok: false, error: `the POS refused the setup: ${result.error}` });
  return res.json({ ...(await state()), connected: result });
}));
