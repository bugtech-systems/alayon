// src/langchain/turnContext.js
// The session context every turn sees (Studio v2 §4): slot values with where each came
// from, how they changed, the last intents and the slots each extracted, and the tool
// results gathered so far, with freshness. Pure functions only; storage lives in
// src/runtime/sessionContext.js.
//
// The accumulator (stored in Redis and in ai_sessions.flow_state.context):
//   { v, turn,
//     slots:    { name: { source, turn, intent, at } },            where each value came from
//     slot_log: [{ turn, slot, op: set|changed|cleared, from, to, intent }]  last 40
//     intents:  [{ turn, intent, extracted: {..}, missing: [..], outcome, at }]  last 5
//     tools:    [{ turn, tool, args, ok, write, error, summary, data, at, fresh_until }]  last 20 }
// Every entry carries the turn it came from, so a rewound or reset session drops the
// entries of turns that no longer exist (pruneAccum).
'use strict';

export const CONTEXT_VERSION = 1;
export const MAX_INTENT_FRAMES = 5;
export const MAX_TOOL_RESULTS = 20;
export const MAX_SLOT_LOG = 40;
export const DEFAULT_READ_TTL_S = 300;
const MAX_DATA_CHARS = 2000;

/** Slots the agent fills itself from the conversation's own facts, never asked for. */
const SYSTEM_SLOTS = new Set(['phone', 'contact_number', 'customer_id']);

export function emptyAccum() {
  return { v: CONTEXT_VERSION, turn: 0, slots: {}, slot_log: [], intents: [], tools: [] };
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const has = (v) => v !== undefined && v !== null && String(v).trim() !== '';
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The stored accumulator, fit for a session that is now at `turnCount` with `slots`:
 * entries from later turns (rewound or reset) are dropped, and slot sources for values
 * that are gone are forgotten. Anything malformed becomes an empty accumulator.
 */
export function pruneAccum(raw, turnCount = 0, slots = {}) {
  if (!isObj(raw) || raw.v !== CONTEXT_VERSION) return emptyAccum();
  const n = Math.max(0, Number(turnCount) || 0);
  const keep = (e) => isObj(e) && Number(e.turn) <= n;
  const values = isObj(slots) ? slots : {};
  const slotMeta = {};
  for (const [k, m] of Object.entries(isObj(raw.slots) ? raw.slots : {})) {
    if (keep(m) && has(values[k])) slotMeta[k] = m;
  }
  return {
    v: CONTEXT_VERSION,
    turn: Math.min(Number(raw.turn) || 0, n),
    slots: slotMeta,
    slot_log: (Array.isArray(raw.slot_log) ? raw.slot_log : []).filter(keep).slice(-MAX_SLOT_LOG),
    intents: (Array.isArray(raw.intents) ? raw.intents : []).filter(keep).slice(-MAX_INTENT_FRAMES),
    tools: (Array.isArray(raw.tools) ? raw.tools : []).filter(keep).slice(-MAX_TOOL_RESULTS),
  };
}

/** A short "key=value; …" line for a tool's data: what a prompt can afford. */
export function summarizeData(data, maxFields = 8) {
  if (data == null) return '';
  if (!isObj(data)) return String(Array.isArray(data) ? `${data.length} rows` : data).slice(0, 200);
  const parts = [];
  for (const [k, v] of Object.entries(data)) {
    if (v == null || v === '') continue;
    if (Array.isArray(v)) parts.push(`${k}=${v.length} items`);
    else if (isObj(v)) parts.push(`${k}={${Object.keys(v).slice(0, 4).join(',')}}`);
    else parts.push(`${k}=${String(v).slice(0, 60)}`);
    if (parts.length >= maxFields) break;
  }
  return parts.join('; ');
}

function capData(data) {
  if (data == null) return null;
  try {
    const s = JSON.stringify(data);
    return s.length <= MAX_DATA_CHARS ? data : { truncated: true, preview: s.slice(0, MAX_DATA_CHARS) };
  } catch { return null; }
}

/**
 * The accumulator after a finished turn.
 * @param {object} prev  pruned accumulator from before the turn
 * @param {object} t     { turn, intent, slotsBefore, slotsAfter, extracted, missing, outcome, toolRuns, at, ttlFor(tool) → seconds|null }
 */
export function advanceAccum(prev, {
  turn, intent = null, slotsBefore = {}, slotsAfter = {}, extracted = {}, missing = [],
  outcome = null, toolRuns = [], at = Date.now(), ttlFor = () => DEFAULT_READ_TTL_S,
} = {}) {
  const base = isObj(prev) && prev.v === CONTEXT_VERSION ? prev : emptyAccum();
  const slots = { ...base.slots };
  const log = [...base.slot_log];
  const before = isObj(slotsBefore) ? slotsBefore : {};
  const after = isObj(slotsAfter) ? slotsAfter : {};
  const said = isObj(extracted) ? extracted : {};

  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const was = before[k];
    const now = after[k];
    if (same(was, now) && (has(now) ? slots[k] : true)) continue;
    if (!has(now)) {
      if (has(was)) log.push({ turn, slot: k, op: 'cleared', from: was, to: null, intent });
      delete slots[k];
      continue;
    }
    // Unchanged but never recorded (a session older than this module): source unknown.
    const source = Object.prototype.hasOwnProperty.call(said, k) ? 'customer'
      : SYSTEM_SLOTS.has(k) ? 'system' : same(was, now) ? 'unknown' : 'agent';
    if (!same(was, now)) log.push({ turn, slot: k, op: has(was) ? 'changed' : 'set', from: has(was) ? was : null, to: now, intent });
    // An unknown origin gets no turn: this turn only noticed the value, it did not set it.
    slots[k] = source === 'unknown' ? { source, turn: null, intent: null, at: null } : { source, turn, intent, at };
  }

  const frames = [...base.intents];
  if (intent) {
    frames.push({
      turn, intent, at,
      extracted: Object.fromEntries(Object.entries(said).filter(([, v]) => has(v))),
      missing: (Array.isArray(missing) ? missing : []).map((m) => (typeof m === 'string' ? m : m?.name)).filter(Boolean),
      outcome: outcome || null,
    });
  }

  const tools = [...base.tools];
  for (const r of Array.isArray(toolRuns) ? toolRuns : []) {
    const tool = r?.tool || r?.call?.name;
    if (!tool) continue;
    const ok = r.ok !== false;
    const write = Boolean(r.write);
    const data = r.result?.data ?? r.data ?? null;
    const ttl = write ? null : ttlFor(tool);
    tools.push({
      turn, tool, at, ok, write,
      args: r.call?.args || r.args || {},
      error: ok ? null : errText(r.error || r.result?.error || r.result?.message).slice(0, 200),
      summary: ok ? summarizeData(data) : '',
      data: ok ? capData(data) : null,
      // A write's result (an order placed) stays true; a read goes stale after its TTL.
      fresh_until: ttl == null ? null : at + ttl * 1000,
    });
  }

  return {
    v: CONTEXT_VERSION,
    turn: Math.max(base.turn, Number(turn) || 0),
    slots,
    slot_log: log.slice(-MAX_SLOT_LOG),
    intents: frames.slice(-MAX_INTENT_FRAMES),
    tools: tools.slice(-MAX_TOOL_RESULTS),
  };
}

function slotSpecs(intentRow) {
  const raw = intentRow?.slot_schema;
  const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? (() => { try { return JSON.parse(raw); } catch { return []; } })() : []);
  return list.map((s) => (typeof s === 'string' ? { name: s, required: true } : s))
    .filter((s) => s?.name)
    .map((s) => ({ name: s.name, type: s.type || 'string', required: s.required !== false, label: s.label || null }));
}

/**
 * The TurnContext: one shape every stage reads (Studio v2 §4.1).
 * @param {object} p { session, accum, turn, mode, channel, customer, userText, language, intentRow, now }
 */
export function buildTurnContext({
  session = {}, accum = emptyAccum(), turn = null, mode = null, channel = null,
  customer = null, userText = '', language = null, intentRow = null, now = Date.now(),
} = {}) {
  const values = isObj(session.slots) ? session.slots : {};
  const specs = slotSpecs(intentRow);
  const filled = specs.filter((s) => has(values[s.name])).map((s) => s.name);
  const missing = specs.filter((s) => s.required && !has(values[s.name])).map((s) => s.name);
  const history = Array.isArray(session.flow_state?.turn_context) ? session.flow_state.turn_context : [];
  return {
    v: CONTEXT_VERSION,
    session: { id: session.id || null, turn: turn ?? (Number(session.turn_count) || 0) + 1, mode, channel },
    customer: customer ? { id: customer.id || null, name: customer.name || customer.first_name || null } : null,
    message: { text: String(userText || ''), language },
    history: { recent: history.slice(-12).map((m) => ({ role: m.role, text: m.text, intent: m.intent || null })) },
    slots: {
      values: Object.entries(values).filter(([, v]) => has(v)).map(([name, value]) => ({
        name, value, ...(accum.slots?.[name] || { source: SYSTEM_SLOTS.has(name) ? 'system' : 'unknown', turn: null, intent: null }),
      })),
      log: (accum.slot_log || []).slice(-10),
    },
    intents: {
      current: intentRow?.name ? { name: intentRow.name, required: specs, filled, missing } : null,
      recent: [...(accum.intents || [])].reverse(),
    },
    tool_results: [...(accum.tools || [])].reverse().map((r) => ({
      ...r, stale: r.fresh_until != null && r.fresh_until < now,
    })),
    awaiting: session.awaiting ? { kind: session.awaiting, detail: session.pending_action || null } : null,
  };
}

const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const pairs = (o, n = 6) => Object.entries(o || {}).slice(0, n).map(([k, v]) => `${k}=${oneLine(typeof v === 'object' ? JSON.stringify(v) : v).slice(0, 60)}`).join(', ');

/** Lines for the classifier: recent intents with their slots, and earlier tool results. */
export function classifierContextLines(ctx, { intents = 4, tools = 4 } = {}) {
  const L = [];
  const frames = (ctx?.intents?.recent || []).slice(0, intents);
  if (frames.length) {
    L.push('RECENT_INTENTS (newest first; reuse their slots when the customer refers back):');
    for (const f of frames) {
      L.push(`- turn ${f.turn} ${f.intent}${f.outcome ? ` (${f.outcome})` : ''}`
        + (Object.keys(f.extracted || {}).length ? ` extracted: ${pairs(f.extracted)}` : '')
        + (f.missing?.length ? ` missing: ${f.missing.join(', ')}` : ''));
    }
  }
  const runs = (ctx?.tool_results || []).filter((r) => r.turn < ctx.session.turn).slice(0, tools);
  if (runs.length) {
    L.push('EARLIER_TOOL_RESULTS (newest first):');
    for (const r of runs) L.push(`- turn ${r.turn} ${r.tool}: ${r.ok ? (r.summary || 'ok') : `failed (${r.error})`}${r.stale ? ' [stale]' : ''}`);
  }
  return L;
}

/** Sections for the composer and the tool agent (markdown headers, like the rest of their prompts). */
export function composerContextSections(ctx, { intents = 3, tools = 5 } = {}) {
  const S = [];
  const frames = (ctx?.intents?.recent || []).slice(0, intents);
  if (frames.length) {
    S.push(`# EARLIER IN THIS CONVERSATION (intents, newest first)\n${frames.map((f) => `- turn ${f.turn}: ${f.intent}`
      + (Object.keys(f.extracted || {}).length ? ` · customer gave ${pairs(f.extracted)}` : '')
      + (f.missing?.length ? ` · still missing ${f.missing.join(', ')}` : '')).join('\n')}`);
  }
  const runs = (ctx?.tool_results || []).filter((r) => r.turn < ctx.session.turn).slice(0, tools);
  if (runs.length) {
    S.push(`# EARLIER TOOL RESULTS (facts from earlier turns; one marked [stale] may have changed: check it again with the tool before quoting it)\n${runs
      .map((r) => `- turn ${r.turn} ${r.tool}: ${r.ok ? (r.summary || 'ok') : `failed (${oneLine(r.error)})`}${r.stale ? ' [stale]' : ''}`).join('\n')}`);
  }
  return S;
}

// A tool error may be an { code, message } object: never print it as [object Object].
function errText(e) {
  if (!e) return 'failed';
  return typeof e === 'string' ? e : String(e.message || e.error?.message || e.error || e.code || JSON.stringify(e));
}
