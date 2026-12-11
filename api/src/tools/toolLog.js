// src/tools/toolLog.js
// The Tool log: one ai_tool_audit row per tool call, from every caller (the agent's turns,
// Studio's Test button, REST and MCP), with what went in, what the tool did and what came out.
//
//   withToolTrace(fn)        run fn with a step collector; returns { value, steps }
//   traceStep(kind, detail)  add a step to the running call's trace (POS request, SQL query,
//                            HTTP call, a note). A no-op outside a tool call.
//   recordToolCall(entry)    write the row. Never throws: logging must not break the call.
//
// Phone numbers, emails and addresses are masked in the stored input and output.
import { AsyncLocalStorage } from 'node:async_hooks';
import { q, newId, nowMs } from '../db.js';

const store = new AsyncLocalStorage();
const MAX_STEPS = 50;
const MAX_JSON = 24_000;

export async function withToolTrace(fn) {
  const steps = [];
  const t0 = Date.now();
  const value = await store.run({ steps, t0 }, fn);
  return { value, steps };
}

export function traceStep(kind, detail = {}) {
  const s = store.getStore();
  if (!s || s.steps.length >= MAX_STEPS) return;
  s.steps.push({ kind, at_ms: Date.now() - s.t0, ...detail });
}

const PII_ARG_KEYS = new Set(['phone', 'contact_number', 'mobile', 'email', 'address', 'first_name', 'last_name', 'name']);
const PII_DATA_KEYS = /^(phone|mobile|contact_?number|contactphone|email|address|address_?line|line1|line2|street)$/i;

const maskText = (v) => (v.length <= 2 ? '**' : v[0] + '*'.repeat(Math.max(1, v.length - 2)) + v.slice(-1));

/** Mask personal fields in a tool's input. */
export function maskInput(args) {
  if (!args || typeof args !== 'object') return args ?? null;
  const out = {};
  for (const [k, v] of Object.entries(args)) out[k] = PII_ARG_KEYS.has(k.toLowerCase()) && typeof v === 'string' ? maskText(v) : v;
  return out;
}

/** Mask contact details anywhere in a tool's output (names stay: the log is for the store's staff). */
export function maskOutput(value, depth = 0) {
  if (depth > 8 || value == null) return value ?? null;
  if (Array.isArray(value)) return value.map((v) => maskOutput(v, depth + 1));
  if (typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = PII_DATA_KEYS.test(k) && typeof v === 'string' && v ? maskText(v) : maskOutput(v, depth + 1);
  }
  return out;
}

/** JSON for a jsonb column, cut down when it is too big to keep whole. */
function fit(value) {
  if (value === undefined) return null;
  const text = JSON.stringify(value);
  if (text == null) return null;
  if (text.length <= MAX_JSON) return text;
  if (Array.isArray(value)) {
    let n = value.length;
    while (n > 1 && JSON.stringify(value.slice(0, n)).length > MAX_JSON) n = Math.floor(n / 2);
    return JSON.stringify({ truncated: true, total: value.length, shown: n, items: value.slice(0, n) });
  }
  return JSON.stringify({ truncated: true, preview: text.slice(0, MAX_JSON) });
}

/**
 * Write one Tool log row.
 * @param {object} e
 * @param {string} e.tool
 * @param {string} e.phase      read | preview | commit | replay | denied | failed
 * @param {string} [e.channel]  agent | studio | rest | mcp
 */
export async function recordToolCall({
  tool, phase, channel = 'agent', actor = null, args = null, ok = null, error = null, message = null,
  data, steps = null, durationMs = null, sessionId = null, idempotencyKey = null, source = null,
}) {
  await q(
    `INSERT INTO ai_tool_audit (id, actor, actor_role, channel, tool, phase, args, ok, error, idempotency_key,
                                duration_ms, created_at, session_id, source, message, result, steps)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [newId('tau'), actor?.id || null, actor?.role || null, channel, tool, phase,
      JSON.stringify(maskInput(args || {})), ok, error ? String(error).slice(0, 1000) : null, idempotencyKey,
      durationMs, nowMs(), sessionId, source, message ? String(message).slice(0, 2000) : null,
      data === undefined ? null : fit(maskOutput(data)), steps?.length ? fit(steps) : null],
  ).catch(() => { /* the log must never break the call */ });
}
