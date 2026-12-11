// src/tools/guard.js
// One guard for every way a tool can be called from outside a conversation
// (MCP and the REST tools route). Reads run directly. Writes are two calls:
//
//   1. preview  → normalized args, warnings, and a confirm_token bound to
//                 (tenant, actor, tool, args) that expires in 5 minutes
//   2. commit   → same args + confirm_token + idempotency_key
//                 (+ confirm_text for voids/refunds/cancels/deletes)
//
// A retried commit with the same idempotency_key returns the stored result
// instead of running the tool again. Every call lands in ai_tool_audit: runTool logs the
// calls that run (toolLog.js); the guard logs previews, refusals and replays.
// (The confirm-token protocol is engineering synthesis from the spec.)
import { q, one, tx, newId, nowMs, currentTenant } from '../db.js';
import { runTool, getTool, isWriteTool } from './index.js';
import { signConfirmToken, verifyConfirmToken, argsHash } from '../auth/tokens.js';

export const WRITE_ROLES = new Set(['owner', 'manager']);
const DESTRUCTIVE = /(void|delete|refund|cancel|archive|stop|merge)/i;
const ID_KEYS = ['code', 'order_code', 'order_id', 'payment_id', 'customer_id', 'id', 'reference'];
const AMOUNT_KEYS = ['amount', 'total', 'price', 'amount_due', 'payment_amount'];
const QTY_KEYS = ['qty', 'quantity', 'quantity_delta'];
const PII_KEYS = new Set(['phone', 'contact_number', 'mobile', 'email', 'address', 'first_name', 'last_name', 'name']);
const CONTROL_KEYS = new Set(['confirm_token', 'idempotency_key', 'confirm_text', 'tenant_id']);

export class GuardError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message); this.code = code; this.status = status; Object.assign(this, extra);
  }
}

/** Split caller input into the tool's own args and the guard's control fields. Never accept tenant_id. */
export function splitInput(input = {}) {
  const args = {}; const control = {};
  for (const [k, v] of Object.entries(input || {})) {
    if (k === 'tenant_id') continue;
    if (CONTROL_KEYS.has(k)) control[k] = v; else args[k] = v;
  }
  return { args, control };
}

export function maskArgs(args) {
  if (!args || typeof args !== 'object') return args;
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    out[k] = PII_KEYS.has(String(k).toLowerCase()) && typeof v === 'string'
      ? (v.length <= 2 ? '**' : v[0] + '*'.repeat(Math.max(1, v.length - 2)) + v.slice(-1))
      : v;
  }
  return out;
}

const actorKey = (actor) => `${currentTenant()}:${actor.id}`;

function confirmTextFor(tool, args) {
  if (!DESTRUCTIVE.test(tool)) return null;
  for (const k of ID_KEYS) if (args[k] != null && args[k] !== '') return String(args[k]);
  return tool; // no record code in the args: retype the tool name
}

async function warningsFor(args) {
  const warnings = [];
  const settings = await one(`SELECT metadata FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`).catch(() => null);
  const threshold = Number(settings?.metadata?.write_amount_threshold ?? 5000);
  for (const k of AMOUNT_KEYS) {
    const n = Number(args[k]);
    if (Number.isFinite(n) && n > threshold) warnings.push(`${k} ${n} is above this store's limit of ${threshold}`);
    if (Number.isFinite(n) && n < 0) warnings.push(`${k} is negative`);
  }
  for (const k of QTY_KEYS) {
    const n = Number(args[k]);
    if (args[k] != null && Number.isFinite(n) && n <= 0 && k !== 'quantity_delta') warnings.push(`${k} must be more than 0`);
  }
  return warnings;
}

export async function audit({ actor, channel, tool, phase, args, ok = null, error = null, idempotencyKey = null, durationMs = null }) {
  await q(
    `INSERT INTO ai_tool_audit (id, actor, actor_role, channel, tool, phase, args, ok, error, idempotency_key, duration_ms, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [newId('tau'), actor?.id || null, actor?.role || null, channel, tool, phase,
      JSON.stringify(maskArgs(args || {})), ok, error ? String(error).slice(0, 500) : null,
      idempotencyKey, durationMs, nowMs()],
  ).catch(() => { /* audit must never break the call */ });
}

/**
 * Call a tool through the guard.
 * @param {object} p
 * @param {string} p.tool
 * @param {object} p.input     tool args plus confirm_token / idempotency_key / confirm_text
 * @param {{id:string, role:string}} p.actor
 * @param {'mcp'|'rest'} p.channel
 * @returns {Promise<object>}  { phase, ...result }
 */
export async function guardedCall({ tool, input, actor, channel }) {
  if (!getTool(tool)) throw new GuardError('unknown_tool', `no tool named ${tool}`, 404);
  const { args, control } = splitInput(input);
  const t0 = Date.now();

  if (!isWriteTool(tool)) {
    // runTool writes the Tool log row (input, steps, output).
    const res = await runTool(tool, { args, session: null, channel, actor });
    return { phase: 'read', ok: res?.ok !== false, data: res?.data ?? null, message: res?.message ?? null, steps: res?.steps || [], duration_ms: Date.now() - t0 };
  }

  if (!WRITE_ROLES.has(actor?.role)) {
    await audit({ actor, channel, tool, phase: 'denied', args, ok: false, error: 'role' });
    throw new GuardError('forbidden', 'changes need an owner or manager', 403);
  }

  // ── Preview ────────────────────────────────────────────
  if (!control.confirm_token) {
    const needText = confirmTextFor(tool, args);
    await audit({ actor, channel, tool, phase: 'preview', args, ok: true });
    return {
      phase: 'preview',
      ok: true,
      tool,
      args: maskArgs(args),
      warnings: await warningsFor(args),
      confirm_token: signConfirmToken({ userId: actorKey(actor), tool, args }),
      expires_in_sec: 300,
      requires_confirm_text: needText,
      next: 'Call again with the same args plus confirm_token and a new idempotency_key'
        + (needText ? ` and confirm_text "${needText}"` : '') + '.',
    };
  }

  // ── Commit ─────────────────────────────────────────────
  const check = verifyConfirmToken(control.confirm_token, { userId: actorKey(actor), tool, args });
  if (!check.ok) {
    await audit({ actor, channel, tool, phase: 'denied', args, ok: false, error: `confirm_token:${check.reason}` });
    throw new GuardError('confirm_token_invalid', `confirm_token ${check.reason}; preview again`, 428);
  }
  const key = String(control.idempotency_key || '');
  if (!/^[A-Za-z0-9_.:-]{8,128}$/.test(key)) {
    throw new GuardError('idempotency_key_required', 'idempotency_key (8-128 chars) is required to commit', 400);
  }
  const needText = confirmTextFor(tool, args);
  if (needText && String(control.confirm_text ?? '') !== needText) {
    await audit({ actor, channel, tool, phase: 'denied', args, ok: false, error: 'confirm_text', idempotencyKey: key });
    throw new GuardError('confirm_text_mismatch', `type "${needText}" in confirm_text to confirm`, 428);
  }

  const hash = argsHash(args);
  const claimed = await tx(async (c) => {
    const ins = await c.query(
      `INSERT INTO ai_tool_idempotency (key, tool, actor, args_hash, status, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'pending',$5,$5) ON CONFLICT (tenant_id, key) DO NOTHING RETURNING key`,
      [key, tool, actor.id, hash, nowMs()]);
    if (ins.rowCount) return { fresh: true };
    const prev = (await c.query(`SELECT tool, args_hash, status, result FROM ai_tool_idempotency WHERE key = $1`, [key])).rows[0];
    return { fresh: false, prev };
  });

  if (!claimed.fresh) {
    const { prev } = claimed;
    if (prev.tool !== tool || prev.args_hash !== hash) {
      throw new GuardError('idempotency_key_reused', 'this idempotency_key was used for a different call', 409);
    }
    if (prev.status === 'pending') throw new GuardError('in_progress', 'this change is still running', 409);
    await audit({ actor, channel, tool, phase: 'replay', args, ok: prev.status === 'done', idempotencyKey: key });
    return { phase: 'replay', ...(prev.result || {}) };
  }

  let res; let err = null;
  try {
    res = await runTool(tool, { args, session: null, channel, actor, idempotencyKey: key });
  } catch (e) { err = e; }
  const ok = !err && res?.ok !== false;
  const result = { ok, tool, data: res?.data ?? null, message: res?.message ?? (err ? 'tool failed' : null) };
  await q(`UPDATE ai_tool_idempotency SET status = $1, result = $2, updated_at = $3 WHERE key = $4`,
    [ok ? 'done' : 'failed', JSON.stringify(result), nowMs(), key]);
  if (err) await audit({ actor, channel, tool, phase: 'failed', args, ok: false, error: err.message, idempotencyKey: key, durationMs: Date.now() - t0 });
  return { phase: 'commit', ...result, steps: res?.steps || [], duration_ms: Date.now() - t0 };
}
