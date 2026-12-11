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
  /^\/custom-tools(\/|$)/,
  /^\/settings(\/|$)/,
  /^\/scopes(\/|$)/,
  /^\/kinds(\/|$)/,
  /^\/models(\/(?!test-chat)|$)/,
  // Changes that alter what the live agent does.
  /^\/learning\/proposals\/[^/]+\/approve$/,
  /^\/learning\/intents\/[^/]+\/rollback$/,
  /^\/learning\/intents\/[^/]+\/versions\/[^/]+\/restore$/,
  /^\/learning\/procedures\/[^/]+\/activate$/,
  /^\/memory\/procedures\/[^/]+\/activate$/,
  /^\/learning\/train-mode$/,
  // Approving a trainer's pick writes training memory.
  /^\/learning\/suggestions\/[^/]+\/(approve|reject)$/,
  /^\/learning\/suggestions\/bulk$/,
];

/* Writes store staff (cashier) may make: talk to the agent and rate its replies. */
const STAFF_WRITES = [
  ['POST', /^\/chat-view\/turn\/?$/],
  ['POST', /^\/chat-view\/messages\/[^/]+\/rate\/?$/],
  ['POST', /^\/chat-view\/messages\/[^/]+\/regenerate\/?$/],
  ['POST', /^\/playground\/turn\/?$/],
  ['POST', /^\/messages\/[^/]+\/feedback\/?$/],
  ['GET', /^\/messages\/[^/]+\/feedback\/?$/],
  ['POST', /^\/sessions\/[^/]+\/reset\/?$/],
];

/**
 * Per-turn overrides a non-admin may send. Everything else (models, prompts) is
 * dropped. Values are clamped so a request cannot push the agent outside safe bounds.
 */
const STAFF_OVERRIDES = {
  // An AI mode (turnPolicy.js AI_MODES) names a preset of the overrides below.
  ai_mode: (v) => (v === 'strict' || v === 'open' || v === 'training' ? v : undefined),
  train_mode: (v) => (v === 'off' || v === 'guided' || v === 'free' ? v : undefined),
  // Answer mode (Strict/Open) and whether this Turn may raise Proposals: picking them in the
  // Playground is choosing the AI mode, which staff may do.
  strict_grounding: (v) => (typeof v === 'boolean' ? v : undefined),
  observe_learning: (v) => (typeof v === 'boolean' ? v : undefined),
  temperature: (v) => (Number.isFinite(Number(v)) ? Math.min(1, Math.max(0, Number(v))) : undefined),
  scope: (v) => (typeof v === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(v) ? v : undefined),
  skip_tools: (v) => (typeof v === 'boolean' ? v : undefined),
  max_iterations: (v) => (Number.isInteger(Number(v)) ? Math.min(8, Math.max(1, Number(v))) : undefined),
};

/** Keep only the overrides a non-admin may send, with their values clamped. */
export function staffOverrides(overrides) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return {};
  const out = {};
  for (const [key, clean] of Object.entries(STAFF_OVERRIDES)) {
    if (key in overrides) {
      const v = clean(overrides[key]);
      if (v !== undefined) out[key] = v;
    }
  }
  return out;
}

/**
 * Coarse route policy, applied after requireAuth on the /api router.
 *   service  → only the inbound SMS routes
 *   rider    → no studio access
 *   cashier  → store staff: read, plus chatting with the agent (Chat view and
 *              Playground) and rating replies; no memory, intent or config writes
 *   trainer  → read + training/intents/chat writes
 *   owner/manager → everything
 * Request-body `overrides` are cut to STAFF_OVERRIDES for non-admins: staff may
 * pick the AI mode, but model and prompt overrides stay with owners and managers.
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
    if (role === 'cashier' && !STAFF_WRITES.some(([m, re]) => m === method && re.test(path))) {
      return res.status(403).json({ ok: false, error: 'forbidden' });
    }
    if (!ADMIN_ROLES.includes(role) && ADMIN_WRITES.some((re) => re.test(path))) {
      return res.status(403).json({ ok: false, error: 'forbidden' });
    }
    if (!ADMIN_ROLES.includes(role) && req.body && typeof req.body === 'object' && 'overrides' in req.body) {
      const kept = staffOverrides(req.body.overrides);
      if (Object.keys(kept).length) req.body.overrides = kept;
      else delete req.body.overrides;
    }
  }
  return next();
}
