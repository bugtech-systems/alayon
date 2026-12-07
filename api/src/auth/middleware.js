// src/auth/middleware.js
import { config } from '../config.js';
import { verifyJwt, safeEqual } from './tokens.js';
import { withTenant } from '../db.js';

export const STAFF_ROLES = ['owner', 'manager', 'trainer', 'cashier'];
export const EDITOR_ROLES = ['owner', 'manager', 'trainer'];
export const ADMIN_ROLES = ['owner', 'manager'];

/**
 * Resolve the caller from `Authorization: Bearer …`.
 * - The GSM worker presents SERVICE_TOKEN and becomes role "service".
 * - Everyone else presents a JWT from POST /api/auth/login.
 * Responds 401 when there is no valid credential.
 */
export function requireAuth(req, res, next) {
  const header = req.get('authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (!m) return res.status(401).json({ ok: false, error: 'unauthorized' });
  const token = m[1].trim();

  const svc = config.auth.serviceToken;
  if (svc && safeEqual(token, svc)) {
    // Until modems map to tenants (GSM gateway rewrite), the worker acts for the default tenant.
    req.user = { id: 'svc:gsm', role: 'service', tenant_id: config.defaultTenantId };
    return next();
  }

  try {
    const claims = verifyJwt(token);
    req.user = {
      id: claims.sub,
      role: claims.role,
      username: claims.username || null,
      tenant_id: claims.tenant_id ?? null,
      ...(claims.auth === 'pos' ? {
        auth: 'pos',
        pos_user_id: claims.pos_user_id || null,
        pos_store_id: claims.pos_store_id || null,
        pos_stores: Array.isArray(claims.pos_stores) ? claims.pos_stores : [],
      } : {}),
    };
    return next();
  } catch (e) {
    return res.status(401).json({ ok: false, error: 'unauthorized', reason: e.code || 'invalid' });
  }
}

/**
 * Run the rest of the request inside the caller's tenant, so every query
 * from src/db.js sets app.tenant_id and RLS applies. No tenant → 403.
 */
export function tenantContext(req, res, next) {
  const tenantId = req.user?.tenant_id;
  if (!tenantId) return res.status(403).json({ ok: false, error: 'no tenant on token' });
  try {
    return withTenant(tenantId, () => next());
  } catch {
    return res.status(403).json({ ok: false, error: 'invalid tenant on token' });
  }
}

export function requireRole(...roles) {
  const allowed = new Set(roles.flat());
  return (req, res, next) => {
    if (req.user && allowed.has(req.user.role)) return next();
    return res.status(403).json({ ok: false, error: 'forbidden', role: req.user?.role || null });
  };
}

/* Routes the GSM service may call with its service token. */
const SERVICE_ROUTES = [
  ['POST', /^\/sms\/inbound\/?$/],
  ['POST', /^\/agent\/sms\/inbound\/?$/],
];

/* Writes that change platform-wide config: owner/manager only. */
const ADMIN_WRITES = [
  /^\/settings(\/|$)/,
  /^\/scopes(\/|$)/,
  /^\/kinds(\/|$)/,
  /^\/models(\/(?!test-chat)|$)/,
  // Changes that alter what the live agent does.
  /^\/learning\/proposals\/[^/]+\/approve$/,
  /^\/learning\/intents\/[^/]+\/rollback$/,
  /^\/learning\/procedures\/[^/]+\/activate$/,
  /^\/learning\/train-mode$/,
];

/**
 * Coarse route policy, applied after requireAuth on the /api router.
 *   service  → only the inbound SMS routes
 *   rider    → no studio access
 *   cashier  → read-only
 *   trainer  → read + training/intents/chat writes
 *   owner/manager → everything
 * Request-body `overrides` (model/prompt overrides) are stripped for non-admins.
 */
export function routePolicy(req, res, next) {
  const role = req.user?.role;
  const path = req.path;
  const method = req.method;

  if (role === 'service') {
    const ok = SERVICE_ROUTES.some(([m, re]) => m === method && re.test(path));
    return ok ? next() : res.status(403).json({ ok: false, error: 'forbidden' });
  }
  if (!STAFF_ROLES.includes(role)) {
    return res.status(403).json({ ok: false, error: 'forbidden', role: role || null });
  }

  const isRead = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
  if (!isRead) {
    if (role === 'cashier') return res.status(403).json({ ok: false, error: 'forbidden' });
    if (!ADMIN_ROLES.includes(role) && ADMIN_WRITES.some((re) => re.test(path))) {
      return res.status(403).json({ ok: false, error: 'forbidden' });
    }
    if (!ADMIN_ROLES.includes(role) && req.body && typeof req.body === 'object' && 'overrides' in req.body) {
      delete req.body.overrides;
    }
  }
  return next();
}
