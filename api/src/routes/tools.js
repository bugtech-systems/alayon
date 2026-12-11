// src/routes/tools.js
import { Router } from 'express';
import { q, nowMs, newId } from '../db.js';
import { listToolSpecs, getTool, runTool, isWriteTool } from '../tools/index.js';
import { log } from '../logger.js';
import { guardedCall, GuardError } from '../tools/guard.js';
import { ADMIN_ROLES } from '../auth/middleware.js';
import { businessTypeForTenant } from '../pos/client.js';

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
    }));

    res.json({ ok: true, count: tools.length, business_type: businessTypeForTenant(), tools });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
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

/* ── GET /tools/registry ─────────────────────────────────── */
toolsRouter.get('/tools/registry', (_req, res) => {
  const tools = listToolSpecs().map((t) => ({
    name: t.name,
    mutating: !!t.mutating,
    requires: Array.isArray(t.required_args) ? t.required_args : (t.mutating && t.args ? Object.keys(t.args) : []),
  }));
  res.json({ ok: true, tools });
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
