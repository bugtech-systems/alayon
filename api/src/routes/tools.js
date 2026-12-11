// src/routes/tools.js
import { Router } from 'express';
import { q, nowMs, newId } from '../db.js';
import { listToolSpecs, getTool, runTool, isWriteTool, defaultToolsForStore } from '../tools/index.js';
import { log } from '../logger.js';
import { guardedCall, GuardError } from '../tools/guard.js';
import { ADMIN_ROLES } from '../auth/middleware.js';
import { businessTypeForTenant } from '../pos/client.js';
import { definitionFile, ToolDefinitionError } from '../tools/definition.js';
import { saveTool, resetDefault, exportTools, importTools } from '../tools/catalog.js';

export const toolsRouter = Router();

/* ── GET /tools ──────────────────────────────────────────── */
toolsRouter.get('/tools', (_req, res) => {
  try {
    // Training mode's learn.* tools are the agent's own, not the store's: not listed.
    const tools = listToolSpecs().filter((t) => !t.learning).map((t) => ({
      name: t.name,
      description: t.description,
      mutating: !!t.mutating,
      args: t.args || null,
      slots: t.slots || null,
      requires: Array.isArray(t.required_args) ? t.required_args : (t.mutating && t.args ? Object.keys(t.args) : []),
      // default: an Alayon Studio default tool over the POS API; custom: written by the owner.
      source: t.source,
      business_types: t.business_types,
      endpoints: t.endpoints,
      preview: t.preview,
      kind: t.kind,
      audience: t.audience,
      cache_ttl_s: t.cache_ttl_s,
      saves: t.saves,
    }));

    res.json({ ok: true, count: tools.length, business_type: businessTypeForTenant(), tools });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

/* ── GET /tools/registry ─────────────────────────────────── */
toolsRouter.get('/tools/registry', (_req, res) => {
  const tools = listToolSpecs().map((t) => ({
    name: t.name,
    mutating: !!t.mutating,
    requires: Array.isArray(t.required_args) ? t.required_args : (t.mutating && t.args ? Object.keys(t.args) : []),
  }));
  res.json({ ok: true, tools });
});

/* ── Default tools: per-store settings (ai_tool_settings, migration m018) ──
 * GET    /tools/defaults          every default tool this store is offered, removed ones too
 * PUT    /tools/defaults/:name    { enabled?, description?, guidance? } (owner or manager)
 * DELETE /tools/defaults/:name    back to the shipped tool (owner or manager)
 */
const defaultView = ({ spec, shipped = spec, edited = false, enabled, description, guidance, updated_at, updated_by }) => ({
  name: spec.name,
  enabled,
  description: description || spec.description || '',
  shipped_description: shipped.description || '',
  customized: Boolean(description || guidance || edited),
  // The Store changed the tool itself (its calls, inputs or saves): its copy runs instead of the shipped one.
  edited,
  definition: spec.definition ? definitionFile(spec.definition) : null,
  shipped_definition: shipped.definition ? definitionFile(shipped.definition) : null,
  audience: spec.audience || 'everyone',
  cache_ttl_s: spec.cache_ttl_s || 0,
  saves: spec.saves || {},
  guidance,
  mutating: !!spec.mutating,
  args: spec.args || null,
  requires: Array.isArray(spec.required_args) ? spec.required_args : (spec.mutating && spec.args ? Object.keys(spec.args) : []),
  business_types: spec.business_types || null,
  endpoints: spec.endpoints || [],
  preview: spec.preview || null,
  updated_at, updated_by,
});

toolsRouter.get('/tools/defaults', (_req, res) => {
  res.json({ ok: true, business_type: businessTypeForTenant(), tools: defaultToolsForStore().map(defaultView) });
});

const text = (v, max) => {
  if (v === undefined) return undefined;
  const s = v == null ? '' : String(v).replace(/\s+/g, ' ').trim();
  if (s.length > max) throw Object.assign(new Error(`keep it under ${max} characters`), { status: 400 });
  return s || null;
};

toolsRouter.put('/tools/defaults/:name', async (req, res, next) => {
  try {
    if (!ADMIN_ROLES.includes(req.user?.role)) return res.status(403).json({ ok: false, error: 'an owner or manager edits tools' });
    const current = defaultToolsForStore().find((t) => t.spec.name === req.params.name);
    if (!current) return res.status(404).json({ ok: false, error: 'not a default tool of this store' });
    const body = req.body || {};
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') return res.status(400).json({ ok: false, error: 'enabled is true or false' });
    let description; let guidance;
    try { description = text(body.description, 600); guidance = text(body.guidance, 1000); } catch (e) { return res.status(400).json({ ok: false, error: e.message }); }
    // The shipped wording saved back is no customization.
    if (description && description === current.shipped.description) description = null;
    const saved = {
      enabled: body.enabled ?? current.enabled,
      description: description === undefined ? current.description : description,
      guidance: guidance === undefined ? current.guidance : guidance,
    };
    const by = req.user?.username || req.user?.sub || null;
    if (saved.enabled && !saved.description && !saved.guidance) {
      await q(`DELETE FROM ai_tool_settings WHERE tool_name = $1`, [current.spec.name]);
    } else {
      await q(`INSERT INTO ai_tool_settings (tool_name, enabled, description, guidance, updated_by, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6)
               ON CONFLICT (tenant_id, tool_name) DO UPDATE SET enabled = EXCLUDED.enabled, description = EXCLUDED.description,
                 guidance = EXCLUDED.guidance, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
        [current.spec.name, saved.enabled, saved.description, saved.guidance, by, nowMs()]);
    }
    log.info('[tools/defaults]', current.spec.name, saved.enabled ? 'on' : 'removed', by);
    res.json({ ok: true, tool: defaultView({ spec: current.spec, shipped: current.shipped, edited: current.edited, ...saved, updated_at: nowMs(), updated_by: by }) });
  } catch (e) { next(e); }
});

toolsRouter.delete('/tools/defaults/:name', async (req, res, next) => {
  try {
    if (!ADMIN_ROLES.includes(req.user?.role)) return res.status(403).json({ ok: false, error: 'an owner or manager edits tools' });
    const current = defaultToolsForStore().find((t) => t.spec.name === req.params.name);
    if (!current) return res.status(404).json({ ok: false, error: 'not a default tool of this store' });
    // Reset: the Store's copy of the tool and its settings go; the shipped tool is back.
    await resetDefault(current.shipped.name);
    res.json({ ok: true, tool: defaultView({ spec: current.shipped, shipped: current.shipped, enabled: true, description: null, guidance: null, updated_at: null, updated_by: null }) });
  } catch (e) { next(e); }
});

/* ── PUT /tools/defaults/:name/definition ────────────────────
 * The Store's own copy of a default tool (the same format as any tool): its steps, inputs,
 * saves, cache. It runs instead of the shipped tool until DELETE /tools/defaults/:name resets it.
 */
toolsRouter.put('/tools/defaults/:name/definition', async (req, res, next) => {
  try {
    if (!ADMIN_ROLES.includes(req.user?.role)) return res.status(403).json({ ok: false, error: 'an owner or manager edits tools' });
    const current = defaultToolsForStore().find((t) => t.shipped.name === req.params.name);
    if (!current) return res.status(404).json({ ok: false, error: 'not a default tool of this store' });
    const raw = { ...(req.body?.definition || req.body || {}), name: current.shipped.name };
    try {
      const saved = await saveTool(raw, { by: req.user?.username || req.user?.sub || null });
      log.info('[tools/defaults] edited', saved.name);
      res.json({ ok: true, tool: saved });
    } catch (e) {
      if (e instanceof ToolDefinitionError) return res.status(400).json({ ok: false, error: e.message });
      throw e;
    }
  } catch (e) { next(e); }
});

/* ── Tool files ──────────────────────────────────────────────
 * GET  /tools/export?names=a,b       a bundle of definitions (alayon.tools/1), never a secret
 * POST /tools/import?dry_run=1       { bundle } or the file itself: what would happen to each tool;
 *                                    without dry_run (owner or manager) it saves them
 */
toolsRouter.get('/tools/export', async (req, res, next) => {
  try {
    const names = String(req.query.names || '').split(',').map((n) => n.trim()).filter(Boolean);
    const bundle = await exportTools(names);
    res.setHeader('content-disposition', `attachment; filename="alayon-tools-${new Date().toISOString().slice(0, 10)}.json"`);
    res.json(bundle);
  } catch (e) { next(e); }
});

toolsRouter.post('/tools/import', async (req, res, next) => {
  try {
    const dryRun = !['0', 'false'].includes(String(req.query.dry_run ?? '1'));
    if (!dryRun && !ADMIN_ROLES.includes(req.user?.role)) return res.status(403).json({ ok: false, error: 'an owner or manager imports tools' });
    const out = await importTools(req.body?.bundle || req.body, { dryRun, by: req.user?.username || req.user?.sub || null });
    res.status(out.ok ? 200 : 400).json(out);
  } catch (e) { next(e); }
});

/* ── GET /tools/:name ────────────────────────────────────── */
toolsRouter.get('/tools/:name', (req, res) => {
  const spec = getTool(req.params.name);
  if (!spec) return res.status(404).json({ ok: false, error: 'tool not found' });
  res.json({
    name: spec.name,
    description: spec.description,
    mutating: spec.write,
    requires: spec.requires,
    parameters: spec.parameters,
  });
});

/* ── POST /tools/:name/check ─────────────────────────────── */
toolsRouter.post('/tools/:name/check', (req, res) => {
  const exists = !!getTool(req.params.name);
  res.json({
    ok: exists,
    tool: req.params.name,
    exists,
    mutating: exists ? isWriteTool(req.params.name) : false,
  });
});

/* ── POST /tools/:name/preview ───────────────────────────
 * Write tools are never run directly. An owner/manager previews the call and
 * gets a confirm token bound to (tenant, user, tool, args). Same guard as MCP.
 */
toolsRouter.post('/tools/:name/preview', async (req, res) => {
  const toolName = req.params.name;
  try {
    if (!isWriteTool(toolName)) {
      if (!getTool(toolName)) return res.status(404).json({ ok: false, error: 'tool not found' });
      return res.json({ ok: true, tool: toolName, mutating: false, confirm_token: null });
    }
    const channel = req.body?.client === 'studio' ? 'studio' : 'rest'; // Studio's Test button
    const out = await guardedCall({ tool: toolName, input: req.body?.args || {}, actor: req.user, channel });
    res.json({ ...out, mutating: true });
  } catch (e) { sendGuardError(res, toolName, e); }
});

/* ── POST /tools/:name/run ───────────────────────────────────
 * Reads run at once. Writes need { args, confirm_token, idempotency_key }
 * (+ confirm_text for voids/refunds/cancels/deletes).
 */
toolsRouter.post('/tools/:name/run', async (req, res) => {
  const toolName = req.params.name;
  const t0 = Date.now();
  try {
    if (!getTool(toolName)) return res.status(404).json({ ok: false, error: 'tool not found' });
    if (isWriteTool(toolName) && !req.body?.confirm_token) {
      if (!ADMIN_ROLES.includes(req.user?.role)) {
        return res.status(403).json({ ok: false, tool: toolName, error: 'write tools need an owner or manager' });
      }
      return res.status(428).json({
        ok: false, tool: toolName, error: 'confirm_token required',
        hint: `POST /api/tools/${toolName}/preview with the same args first`,
      });
    }
    const input = {
      ...(req.body?.args || {}),
      confirm_token: req.body?.confirm_token,
      idempotency_key: req.body?.idempotency_key,
      confirm_text: req.body?.confirm_text,
    };
    const channel = req.body?.client === 'studio' ? 'studio' : 'rest'; // Studio's Test button
    const out = await guardedCall({ tool: toolName, input, actor: req.user, channel });
    res.json({ ...out, tool: toolName, duration_ms: Date.now() - t0, error: out.ok ? null : out.message });
  } catch (e) { sendGuardError(res, toolName, e); }
});

function sendGuardError(res, toolName, e) {
  if (e instanceof GuardError) {
    return res.status(e.status).json({ ok: false, tool: toolName, error: e.message, code: e.code });
  }
  log.error('[tools/run]', toolName, e?.message);
  return res.status(500).json({ ok: false, tool: toolName, error: 'tool failed' });
}

/* ── GET /tools/audit/recent ─────────────────────────────
 * The Tool log: every tool call with its input, what it did and what it returned.
 * Filters: tool, channel (agent | studio | rest | mcp), ok (true | false), session_id, q (text in
 * the message or error), before (created_at, for the next page).
 */
toolsRouter.get('/tools/audit/recent', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const params = [];
    const where = ['true'];
    const add = (sql, v) => { params.push(v); where.push(sql.replaceAll('?', `$${params.length}`)); };
    if (req.query.tool) add('tool = ?', String(req.query.tool));
    if (req.query.channel) add('channel = ?', String(req.query.channel));
    if (req.query.ok === 'true' || req.query.ok === 'false') add('ok = ?', req.query.ok === 'true');
    if (req.query.session_id) add('session_id = ?', String(req.query.session_id));
    if (req.query.q) add('(message ILIKE ? OR error ILIKE ?)', `%${String(req.query.q).slice(0, 100)}%`);
    if (Number(req.query.before)) add('created_at < ?', Number(req.query.before));
    params.push(limit);
    const rows = await q(
      `SELECT id, tool, phase, actor, actor_role, channel, ok, error, duration_ms, idempotency_key, args,
              session_id, source, message, result, steps, created_at
         FROM ai_tool_audit
        WHERE ${where.join(' AND ')}
        ORDER BY created_at DESC
        LIMIT $${params.length}`,
      params,
    );
    const list = rows?.rows || rows || [];
    const tools = await q(`SELECT DISTINCT tool FROM ai_tool_audit ORDER BY tool`).catch(() => []);
    res.json({ ok: true, count: list.length, rows: list, tools: (tools?.rows || tools || []).map((r) => r.tool) });
  } catch (e) { next(e); }
});
