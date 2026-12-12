// src/routes/auth.js
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { one, q, nowMs } from '../db.js';
import { signJwt, safeEqual } from '../auth/tokens.js';
import { hashPassword, verifyPassword, isScryptHash } from '../auth/password.js';
import { requireAuth } from '../auth/middleware.js';
import { log } from '../logger.js';

export const authRouter = Router();

const loginLimiter = rateLimit({
  windowMs: 60_000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { ok: false, error: 'too many login attempts, try again in a minute' },
});

const LoginBody = z.object({
  username: z.string().min(1).max(200),
  password: z.string().min(1).max(500),
  tenant_id: z.string().regex(/^[a-z0-9_-]{3,64}$/).optional(),
});

/**
 * POST /api/auth/login  { username, password } → { token, user }
 * `username` matches users.username or users.email.
 * Legacy rows that still hold a plaintext `password` are verified once,
 * upgraded to a scrypt `password_hash`, and the plaintext column is cleared.
 */
authRouter.post('/auth/login', loginLimiter, async (req, res, next) => {
  try {
    const parsed = LoginBody.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ ok: false, error: 'username and password are required' });
    const { username, password, tenant_id: wantedTenant } = parsed.data;

    const user = await one(
      `SELECT id, username, email, role, password_hash, password
         FROM users
        WHERE (lower(username) = lower($1) OR lower(email) = lower($1))
          AND deleted_at IS NULL
        LIMIT 1`,
      [username],
    );

    const deny = () => res.status(401).json({ ok: false, error: 'invalid username or password' });
    if (!user) return deny();

    let ok = false;
    if (isScryptHash(user.password_hash)) {
      ok = await verifyPassword(password, user.password_hash);
    } else if (/^\$2[aby]\$/.test(user.password_hash || '')) {
      // bcrypt hashes written by the POS app.
      ok = await bcrypt.compare(password, user.password_hash);
    } else if (user.password && !user.password_hash) {
      // Legacy plaintext column: verify once, then upgrade to scrypt and clear it.
      ok = safeEqual(user.password, password);
      if (ok && password.length >= 8) {
        const hash = await hashPassword(password);
        await q(`UPDATE users SET password_hash = $1, password = NULL, updated_at = $2 WHERE id = $3`,
          [hash, nowMs(), user.id]);
      } else if (ok) {
        log.warn(`[auth] user ${user.id} has a short legacy password; reset it with npm run user:password`);
      }
    }
    if (!ok) return deny();

    // Tenant and role come from tenant_users, read through the SECURITY DEFINER
    // function user_memberships() because no tenant is known yet at login.
    const memberships = await q(
      `SELECT tenant_id, role FROM user_memberships($1) ORDER BY tenant_id`,
      [user.id],
    );
    const m = wantedTenant
      ? memberships.find((r) => r.tenant_id === wantedTenant)
      : memberships[0];
    if (!m) {
      return res.status(403).json({ ok: false, error: 'this user is not a member of any store', tenants: memberships.map((r) => r.tenant_id) });
    }

    const token = signJwt({ sub: user.id, role: m.role, tenant_id: m.tenant_id, username: user.username || user.email });
    return res.json({
      ok: true,
      token,
      user: { id: user.id, username: user.username, email: user.email, role: m.role, tenant_id: m.tenant_id },
      tenants: memberships.map((r) => r.tenant_id),
    });
  } catch (e) { next(e); }
});

/** GET /api/auth/me → the caller as the API sees them. */
authRouter.get('/auth/me', requireAuth, (req, res) => {
  res.json({ ok: true, user: req.user });
});

/* ── Sign in with an Alayon POS account ───────────────────────────
 * The POS is the identity provider: the studio sends the POS email and password (or PIN)
 * to the POS, never stores them, and issues its own token for the POS store that was
 * opened. Each POS store is its own AI tenant (src/pos/tenants.js), so an owner trains
 * each store's agent separately and switches stores without signing in again.
 */
const POS_ROLE_MAP = { OWNER: 'owner', ADMIN: 'manager', CASHIER: 'cashier', DISPATCHER: 'cashier' };
const mapPosRole = (r) => POS_ROLE_MAP[String(r || '').toUpperCase()] || 'rider';
const CAN_PROVISION = new Set(['owner', 'manager']);

const PosLoginBody = z.object({
  email: z.string().email().max(200),
  password: z.string().min(1).max(128).optional(),
  pin: z.string().regex(/^\d{4,8}$/).optional(),
  store_id: z.string().uuid().optional(),
}).refine((b) => b.password || b.pin, { message: 'password or pin is required' });

function storeClaims(stores) {
  return (stores || []).map((s) => ({
    id: s.id, slug: s.slug, name: s.name, type: s.type || s.businessType || null,
    role: s.role, active: s.isActive !== false,
  }));
}

/** Upsert the studio user for a POS user (no local password: they always sign in through the POS). */
async function upsertPosUser(posUser) {
  const userId = `pos_${posUser.id}`;
  const now = nowMs();
  await q(
    `INSERT INTO users (id, username, email, role, metadata, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6)
     ON CONFLICT (id) DO UPDATE
        SET username = EXCLUDED.username, email = EXCLUDED.email,
            metadata = COALESCE(users.metadata, '{}'::jsonb) || EXCLUDED.metadata, updated_at = EXCLUDED.updated_at`,
    [userId, posUser.name || posUser.email, posUser.email, mapPosRole(posUser.role),
     JSON.stringify({ pos_user_id: posUser.id, auth: 'pos', last_pos_login_at: now }), now]);
  return userId;
}

/** Give the user a membership in `tenantId` with `role` (runs inside that tenant for RLS). */
async function upsertMembership(userId, tenantId, role) {
  const { withTenant } = await import('../db.js');
  await withTenant(tenantId, async () => {
    const now = nowMs();
    const cur = await one(`SELECT id, role FROM tenant_users WHERE user_id = $1 AND tenant_id = $2 AND deleted_at IS NULL`, [userId, tenantId]);
    if (cur) {
      if (cur.role !== role) await q(`UPDATE tenant_users SET role = $1, updated_at = $2 WHERE id = $3`, [role, now, cur.id]);
      return;
    }
    await q(`INSERT INTO tenant_users (id, tenant_id, user_id, role, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)`,
      [`tu_${tenantId}_${userId}`.slice(0, 120), tenantId, userId, role, now]);
  });
}

async function posSessionPayload({ userId, posUser, stores, tenantId, role, storeId }) {
  const { listPosTenants } = await import('../pos/tenants.js');
  const tenants = await listPosTenants();
  const claims = storeClaims(stores);
  const token = signJwt({
    sub: userId, role, tenant_id: tenantId, username: posUser.email,
    auth: 'pos', pos_user_id: posUser.id, pos_store_id: storeId, pos_stores: claims,
  });
  return {
    ok: true,
    token,
    user: { id: userId, username: posUser.name || posUser.email, email: posUser.email, role, tenant_id: tenantId, auth: 'pos', pos_store_id: storeId },
    stores: claims.map((s) => {
      const t = tenants.find((x) => x.pos_store_id === s.id);
      return { ...s, ai_role: mapPosRole(s.role), tenant_id: t?.tenant_id || null, provisioned: Boolean(t) };
    }),
  };
}

/**
 * An owner's or admin's sign-in gives each of their stores the agent's own POS staff account
 * (src/pos/agentAccounts.js), so the agent's tools work in every store, not just the one the
 * shared POS_EMAIL account belongs to. The store being opened is awaited (up to 12 s) so its tools
 * work right away; the others finish in the background. Never fails the sign-in.
 */
async function connectStoreAgents(pos, { actor, openedStoreId, signOut }) {
  try {
    const { connectAgentAccounts } = await import('../pos/agentAccounts.js');
    const { agentAccountKind, tenantForStore } = await import('../pos/client.js');
    const { opened, all } = connectAgentAccounts(pos, {
      actor,
      first: openedStoreId,
      tenantFor: tenantForStore,
      hasAccount: (id) => agentAccountKind(id) === 'store',
    });
    all.catch((e) => log.warn('[auth] agent accounts:', e.message));
    await Promise.race([opened, new Promise((r) => setTimeout(r, 12_000))]);
  } catch (e) {
    log.warn('[auth] agent accounts not set up:', e.message);
    signOut();
  }
}

/**
 * POST /api/auth/pos-login { email, password | pin, store_id? }
 * Opens the asked-for POS store (or the user's default store). A store with no AI tenant
 * yet is set up from the template when the user is its owner or admin.
 */
authRouter.post('/auth/pos-login', loginLimiter, async (req, res, next) => {
  try {
    const posClient = await import('../pos/client.js');
    const { posEnabled, posUserLogin, tenantForStore, PosError } = posClient;
    if (!posEnabled()) return res.status(404).json({ ok: false, error: 'POS sign-in is not configured on this server' });
    const parsed = PosLoginBody.safeParse(req.body || {});
    if (!parsed.success) return res.status(400).json({ ok: false, error: 'email and password (or PIN) are required' });
    const { email, password, pin, store_id: storeId } = parsed.data;

    let pos;
    try {
      pos = await posUserLogin({ email, password, pin, storeId, keepSession: true });
    } catch (e) {
      if (e instanceof PosError && (e.status === 401 || e.status === 400 || e.status === 422)) {
        return res.status(401).json({ ok: false, error: 'invalid POS email or password' });
      }
      if (e instanceof PosError && e.code === 'POS_UNREACHABLE') return res.status(503).json({ ok: false, error: 'the POS is not reachable' });
      throw e;
    }
    // The POS session is kept only to give the user's stores their agent account; every path
    // below signs it out (connectAgentAccounts does, or signOut for an early return).
    const signOut = () => { const { posLogout } = posClient; posLogout(pos.tokens?.refreshToken); };
    if (storeId && pos.merchant.id !== storeId) {
      signOut();
      return res.status(403).json({ ok: false, error: 'you cannot open that POS store' });
    }

    // No store asked for: open the POS default store if it already has an agent, else the
    // first of the user's stores that has one, so signing in never sets up a store by itself.
    let store = pos.stores.find((s) => s.id === pos.merchant.id)
      || { ...pos.merchant, type: pos.merchant.businessType, role: pos.user.role };
    if (!storeId && !tenantForStore(store.id)) {
      const withAgent = pos.stores.find((s) => tenantForStore(s.id) && mapPosRole(s.role) !== 'rider');
      if (withAgent) store = withAgent;
    }
    const role = mapPosRole(store.role || pos.user.role);
    if (role === 'rider') { signOut(); return res.status(403).json({ ok: false, error: `the POS role ${pos.user.role} has no studio access` }); }

    let tenantId = tenantForStore(store.id);
    if (!tenantId) {
      if (!CAN_PROVISION.has(role)) {
        signOut();
        return res.status(403).json({ ok: false, error: 'this store has no AI agent yet; ask the store owner to sign in once to set it up' });
      }
      const { provisionTenantForStore } = await import('../pos/tenants.js');
      tenantId = (await provisionTenantForStore(store, { actor: `pos_${pos.user.id}` })).tenant_id;
    }

    const userId = await upsertPosUser(pos.user);
    await upsertMembership(userId, tenantId, role);
    log.info(`[auth] POS sign-in ${pos.user.id} → ${tenantId} as ${role}`);
    await connectStoreAgents(pos, { actor: userId, openedStoreId: store.id, signOut });
    return res.json(await posSessionPayload({ userId, posUser: pos.user, stores: pos.stores, tenantId, role, storeId: store.id }));
  } catch (e) { next(e); }
});

/**
 * GET /api/auth/stores → the POS stores on the caller's token, with each one's AI tenant.
 * Studio users who did not sign in through the POS get their tenant memberships.
 */
authRouter.get('/auth/stores', requireAuth, async (req, res, next) => {
  try {
    const { listPosTenants } = await import('../pos/tenants.js');
    const tenants = await listPosTenants();
    if (req.user.auth === 'pos') {
      return res.json({
        ok: true,
        current_tenant: req.user.tenant_id,
        stores: (req.user.pos_stores || []).map((s) => {
          const t = tenants.find((x) => x.pos_store_id === s.id);
          return { ...s, ai_role: mapPosRole(s.role), tenant_id: t?.tenant_id || null, provisioned: Boolean(t) };
        }),
      });
    }
    const memberships = await q(`SELECT tenant_id, role FROM user_memberships($1) ORDER BY tenant_id`, [req.user.id]);
    return res.json({
      ok: true,
      current_tenant: req.user.tenant_id,
      stores: memberships.map((m) => {
        const t = tenants.find((x) => x.tenant_id === m.tenant_id);
        return { id: t?.pos_store_id || null, slug: t?.pos_store_slug || null, name: t?.name || m.tenant_id,
          type: t?.business_type || null, role: m.role, ai_role: m.role, tenant_id: m.tenant_id, provisioned: true, active: true };
      }),
    });
  } catch (e) { next(e); }
});

/**
 * POST /api/auth/switch { pos_store_id } | { tenant_id } → a new token for another store.
 * POS users may open any store on their token (an owner/admin sets up its AI tenant on first
 * open); other users may open tenants they are members of.
 */
authRouter.post('/auth/switch', requireAuth, async (req, res, next) => {
  try {
    const body = z.object({ pos_store_id: z.string().uuid().optional(), tenant_id: z.string().regex(/^[a-z0-9_-]{3,64}$/).optional() })
      .refine((b) => b.pos_store_id || b.tenant_id).safeParse(req.body || {});
    if (!body.success) return res.status(400).json({ ok: false, error: 'pos_store_id or tenant_id is required' });
    const { tenantForStore } = await import('../pos/client.js');

    if (req.user.auth === 'pos') {
      const stores = req.user.pos_stores || [];
      let store = body.data.pos_store_id ? stores.find((s) => s.id === body.data.pos_store_id) : null;
      if (!store && body.data.tenant_id) {
        const { listPosTenants } = await import('../pos/tenants.js');
        const t = (await listPosTenants()).find((x) => x.tenant_id === body.data.tenant_id);
        store = t ? stores.find((s) => s.id === t.pos_store_id) : null;
      }
      if (!store) return res.status(403).json({ ok: false, error: 'that store is not on your POS account' });
      const role = mapPosRole(store.role);
      if (role === 'rider') return res.status(403).json({ ok: false, error: `the POS role ${store.role} has no studio access` });
      let tenantId = tenantForStore(store.id);
      if (!tenantId) {
        if (!CAN_PROVISION.has(role)) return res.status(403).json({ ok: false, error: 'this store has no AI agent yet; ask its owner to set it up' });
        const { provisionTenantForStore } = await import('../pos/tenants.js');
        tenantId = (await provisionTenantForStore(store, { actor: req.user.id })).tenant_id;
      }
      await upsertMembership(req.user.id, tenantId, role);
      const posUser = { id: req.user.pos_user_id, email: req.user.username, name: req.user.username };
      return res.json(await posSessionPayload({ userId: req.user.id, posUser, stores: stores.map((s) => ({ ...s, isActive: s.active })), tenantId, role, storeId: store.id }));
    }

    const wanted = body.data.tenant_id || tenantForStore(body.data.pos_store_id);
    const memberships = await q(`SELECT tenant_id, role FROM user_memberships($1)`, [req.user.id]);
    const m = memberships.find((r) => r.tenant_id === wanted);
    if (!m) return res.status(403).json({ ok: false, error: 'you are not a member of that store' });
    const token = signJwt({ sub: req.user.id, role: m.role, tenant_id: m.tenant_id, username: req.user.username });
    return res.json({ ok: true, token, user: { id: req.user.id, username: req.user.username, role: m.role, tenant_id: m.tenant_id } });
  } catch (e) { next(e); }
});
