// src/routes/aiEndpoint.js
// The store's AI server (Studio Settings > AI server).
//   GET  /settings/ai-endpoint        the stored URL, the URL in use and the server default
//   PUT  /settings/ai-endpoint        { url } to set, { url: null } to go back to the default
//   POST /settings/ai-endpoint/test   { url? } list the models it serves (5 s limit)
// All three are owner/manager only (auth/middleware.js: /settings writes are admin writes;
// the test is listed there too, since it makes the server call a URL).
import { Router } from 'express';
import { one, q, nowMs, currentTenant } from '../db.js';
import { DEFAULT_AI_URL, aiBaseUrl, forgetAiUrl, probeAiUrl, validateAiUrl } from '../ai/endpoint.js';
import { invalidateTenant } from '../runtime/cache.js';
import { ADMIN_ROLES } from '../auth/middleware.js';

export const aiEndpointRouter = Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const adminOnly = (req, res, next) => (ADMIN_ROLES.includes(req.user?.role) ? next() : res.status(403).json({ ok: false, error: 'forbidden' }));

async function state() {
  const row = await one(`SELECT ai_base_url FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`);
  return {
    ok: true,
    url: row?.ai_base_url || null,
    effective_url: await aiBaseUrl(currentTenant()),
    default_url: DEFAULT_AI_URL,
    source: row?.ai_base_url ? 'store' : 'server',
    provider: 'ollama',
  };
}

aiEndpointRouter.get('/settings/ai-endpoint', adminOnly, wrap(async (_req, res) => res.json(await state())));

aiEndpointRouter.put('/settings/ai-endpoint', adminOnly, wrap(async (req, res) => {
  const raw = req.body?.url;
  let url = null;
  if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
    const v = await validateAiUrl(raw);
    if (!v.ok) return res.status(400).json({ ok: false, error: v.error });
    url = v.url;
  }
  const r = await q(`UPDATE ai_settings SET ai_base_url = $1, updated_at = $2 WHERE tenant_id = app_tenant() RETURNING id`, [url, nowMs()]);
  if (!r.length) return res.status(404).json({ ok: false, error: 'this store has no agent settings yet' });
  forgetAiUrl(currentTenant());
  await invalidateTenant(currentTenant()).catch(() => {});
  res.json(await state());
}));

aiEndpointRouter.post('/settings/ai-endpoint/test', adminOnly, wrap(async (req, res) => {
  const raw = req.body?.url;
  let url;
  if (raw === undefined || raw === null || String(raw).trim() === '') url = await aiBaseUrl(currentTenant());
  else {
    const v = await validateAiUrl(raw);
    if (!v.ok) return res.status(400).json({ ok: false, error: v.error });
    url = v.url;
  }
  res.json({ url, ...(await probeAiUrl(url)) });
}));
