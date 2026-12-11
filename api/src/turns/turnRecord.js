// src/turns/turnRecord.js
// The Turn record (CONTEXT.md): the stored account of one Turn, kept on the agent's
// outbound message (ai_messages.meta). This module owns that record end to end:
//
//   write      turnMeta()          what persist stores with the reply
//              annotateTurn()      what happens to a Turn after it was sent (Rating,
//                                  superseded by a rerun, alternatives, the pick, promoted)
//   query      turnFilter()        report filters, as a WHERE clause over ai_messages AS m
//              turnSql             the record's fields as SQL, for report aggregates
//   read       readTurn()          one stored row as the current record shape
//              turnView()          one Turn as Studio shows it
//              turnsCsv()          Turns as a spreadsheet
//
// Nothing else reads or writes the record's JSON layout. Records written before a field
// existed are upgraded when read; nothing is backfilled.
import { q } from '../db.js';
import { buildLoopRecord, LOOP_RECORD_VERSION } from '../langchain/loopRecord.js';
import { getTool } from '../tools/index.js';

export const TURN_RECORD_VERSION = LOOP_RECORD_VERSION;

/** Channels whose Turns are customer conversations. A record without a Channel predates
 *  Channels and counts as a customer one. Every other Channel is a test Channel. */
export const CUSTOMER_CHANNELS = Object.freeze(['sms', 'chat', 'studio']);

/** Channel groups a report can ask for (?channel=…): customer conversations, those plus the
 *  Playground, only test Channels, or every Turn. Any other value names one Channel. */
export const CHANNEL_GROUPS = Object.freeze({
  customer: [...CUSTOMER_CHANNELS, ''],
  chats: [...CUSTOMER_CHANNELS, 'playground', ''],
  tests: ['playground', 'simulation', 'eval', 'scenario'],
  all: null,
});

/* ── Write ─────────────────────────────────────────────────────────────────── */

/**
 * The meta stored with an agent reply. `record` takes the inputs of the loop record
 * (trace, timings, toolRuns, userText, reply, stage, awaiting, intent, confidence, channel).
 * `fatal` marks a turn that failed and fell back.
 */
export function turnMeta({ traceId = null, mode = 'langchain_agent', analysis, customerSnapshot, promotion, prediction,
  error, fatal, record = {} } = {}) {
  const loop = buildLoopRecord(record);
  if (fatal) loop.fatal = String(fatal).slice(0, 240);
  const meta = { trace_id: traceId, mode, loop };
  if (analysis !== undefined) meta.analysis = analysis || null;
  if (customerSnapshot !== undefined) meta.customer_snapshot = customerSnapshot || null;
  if (promotion !== undefined) meta.promotion = promotion || null;
  if (prediction !== undefined) meta.prediction = prediction;
  if (error !== undefined) meta.error = error;
  return meta;
}

const ANNOTATIONS = {
  rating: ({ value, at }) => ({ feedback: value, feedback_at: at }),
  superseded: ({ by, reason }) => (by ? { superseded_by: by, superseded_reason: reason } : {}),
  rerun: ({ of, fromIntent }) => ({ rerun_of: of, rerun_from_intent: fromIntent }),
  alternatives: (list) => ({ alternatives: list }),
  pickedAlternative: (id) => ({ picked_alternative: id }),
  promoted: ({ id, kind }) => ({ promoted: { id, kind } }),
};

/**
 * Record what happened to a sent Turn. `patch` holds any of: rating { value, at },
 * superseded { by, reason }, rerun { of, fromIntent }, alternatives [...],
 * pickedAlternative id, promoted { id, kind }. Merges into the record; other keys stay.
 * `updatedAt` also moves the message's updated_at. `db` runs it in a caller's transaction.
 */
export async function annotateTurn(messageId, patch, { updatedAt = null, db = null } = {}) {
  const add = {};
  for (const [key, value] of Object.entries(patch || {})) {
    if (value === undefined) continue;
    if (!ANNOTATIONS[key]) throw new Error(`annotateTurn: unknown annotation ${key}`);
    Object.assign(add, ANNOTATIONS[key](value));
  }
  if (!Object.keys(add).length) return;
  const text = updatedAt == null
    ? `UPDATE ai_messages SET meta = COALESCE(meta, '{}'::jsonb) || $1::jsonb WHERE id = $2`
    : `UPDATE ai_messages SET meta = COALESCE(meta, '{}'::jsonb) || $1::jsonb, updated_at = $3 WHERE id = $2`;
  const params = updatedAt == null ? [JSON.stringify(add), messageId] : [JSON.stringify(add), messageId, updatedAt];
  if (db) await db.query(text, params);
  else await q(text, params);
}

/* ── Query ─────────────────────────────────────────────────────────────────── */

/** A stored list, or an empty one when the record has none or stored null. */
const list = (expr) => `(CASE WHEN jsonb_typeof(${expr}) = 'array' THEN ${expr} ELSE '[]'::jsonb END)`;

/** The record's fields as SQL over ai_messages under `alias` (use 'ai_messages' when unaliased). */
export function turnSqlFor(alias) {
  const M = `${alias}.meta`;
  const L = `${M}->'loop'`;
  const channel = `${L}->>'channel'`;
  const superseded = `COALESCE(${M}->>'superseded_by', '') <> ''`;
  return Object.freeze({
    hasRecord: `${L} IS NOT NULL`,
    channel,
    mode: `${L}->>'mode'`,
    fatal: `(${L}->'fatal') IS NOT NULL`,
    timing: (stage) => `(${L}->'timings'->>'${stage}')::numeric`,
    timings: `${L}->'timings'`,
    confidence: `(${L}->'route'->>'confidence')::numeric`,
    confidenceText: `${L}->'route'->>'confidence'`,
    routedBy: `${L}->'route'->>'routed_by'`,
    awaiting: `${L}->'outcome'->>'awaiting'`,
    guards: list(`${L}->'guards'`),
    tools: list(`${L}->'tools'`),
    pipeline: list(`${L}->'pipeline'`),
    confirm: (key) => `${L}->'confirmation'->>'${key}'`,
    language: (key) => `${L}->'language'->>'${key}'`,
    model: (key) => `${L}->'models'->>'${key}'`,
    /** True when the reply used the memory item whose id is the SQL expression `idExpr`. */
    usedMemory: (idExpr) => `((${L}->'memory'->'examples') ? ${idExpr} OR (${L}->'memory'->'facts') ? ${idExpr}
      OR (${L}->'memory'->'phrasings') ? ${idExpr} OR ${L}->'memory'->'procedure'->>'id' = ${idExpr})`,
    /** 'good' | 'bad' | 'correction' | NULL, whichever word the Rating was stored with. */
    rating: `(CASE COALESCE(${M}->'feedback'->>'feedback', ${M}->>'feedback')
               WHEN 'up' THEN 'good' WHEN 'like' THEN 'good' WHEN 'good' THEN 'good'
               WHEN 'down' THEN 'bad' WHEN 'dislike' THEN 'bad' WHEN 'bad' THEN 'bad'
               WHEN 'correction' THEN 'correction' END)`,
    superseded,
    /** A customer conversation: a customer Channel (or none recorded) and not superseded. */
    counted: `(COALESCE(${channel}, '') IN (${[...CUSTOMER_CHANNELS, ''].map((c) => `'${c}'`).join(', ')}) AND NOT (${superseded}))`,
    /** The reply has a saved compose prompt that can be re-run (not a confirmation question). */
    rerunnablePrompt: `(${M}->'analysis'->'compose'->'trace'->>'system' IS NOT NULL
      AND COALESCE(${M}->'analysis'->'compose'->>'awaiting', '') <> 'confirmation')`,
  });
}

/** The record's fields as SQL over ai_messages AS m. */
export const turnSql = turnSqlFor('m');

const DAY = 86_400_000;

/** Report filters from a request's query string. */
export function turnFilterFromQuery(query = {}) {
  const to = Number(query.to) || Date.now();
  const days = Math.min(Math.max(Number(query.days) || 7, 1), 365);
  const from = Number(query.from) || to - days * DAY;
  const str = (v) => (v == null || v === '' ? null : String(v));
  return {
    from, to,
    channel: str(query.channel), mode: str(query.mode), intent: str(query.intent), stage: str(query.stage),
    routedBy: str(query.routed_by), guard: str(query.guard), tool: str(query.tool),
    toolFailed: query.tool_failed === 'true', langMismatch: query.lang_mismatch === 'true', fatal: query.fatal === 'true',
    slowMs: Number(query.slow_ms) || null, sessionId: str(query.session_id),
    text: query.q ? String(query.q).slice(0, 100) : null,
    // Minutes east of UTC, from the viewer's browser: day buckets follow their local day.
    tzMinutes: Math.max(-840, Math.min(840, Math.round(Number(query.tz) || 0))),
  };
}

/** SQL for the start of the bucket a millisecond timestamp falls in, on the viewer's clock. */
export function bucketSql(column, bucketMs, tzMinutes = 0) {
  const off = Math.round(Number(tzMinutes) || 0) * 60_000;
  const b = Math.max(1, Math.round(Number(bucketMs) || 1));
  return off ? `(((${column} + ${off}) / ${b}) * ${b} - ${off})` : `((${column} / ${b}) * ${b})`;
}

/**
 * WHERE clause over ai_messages AS m for Turns with a record, pushing values onto `params`.
 * By default only Turns on customer Channels count, and a superseded reply doesn't.
 * Naming a Channel shows that Channel; naming a session shows all of its Turns.
 */
export function turnFilter(filter, params) {
  const f = filter || {};
  params.push(f.from, f.to);
  const w = [
    `m.deleted_at IS NULL`, `m.direction = 'out'`, turnSql.hasRecord,
    `m.created_at >= $${params.length - 1}`, `m.created_at <= $${params.length}`,
  ];
  // Every "?" in a fragment is the same value.
  const add = (sql, v) => { params.push(v); w.push(sql.replaceAll('?', `$${params.length}`)); };
  if (f.channel && f.channel in CHANNEL_GROUPS) {
    const group = CHANNEL_GROUPS[f.channel];
    if (group) { params.push(group); w.push(`COALESCE(${turnSql.channel}, '') = ANY($${params.length}::text[])`); }
  } else if (f.channel) add(`${turnSql.channel} = ?`, f.channel);
  else if (!f.sessionId) {
    params.push(CUSTOMER_CHANNELS);
    w.push(`COALESCE(${turnSql.channel}, '') = ANY(array_append($${params.length}::text[], ''))`);
  }
  if (!f.sessionId) w.push(`NOT (${turnSql.superseded})`);
  if (f.mode) add(`${turnSql.mode} = ?`, f.mode);
  if (f.intent) add(`m.intent = ?`, f.intent);
  if (f.stage) add(`m.stage = ?`, f.stage);
  if (f.routedBy) add(`${turnSql.routedBy} = ?`, f.routedBy);
  if (f.guard) add(`jsonb_exists(${turnSql.guards}, ?)`, f.guard);
  if (f.tool) add(`EXISTS (SELECT 1 FROM jsonb_array_elements(${turnSql.tools}) t WHERE t->>'tool' = ?)`, f.tool);
  if (f.toolFailed) w.push(`EXISTS (SELECT 1 FROM jsonb_array_elements(${turnSql.tools}) t WHERE (t->>'ok')::boolean = false)`);
  if (f.langMismatch) w.push(`${turnSql.language('match')} = 'false'`);
  if (f.fatal) w.push(turnSql.fatal);
  if (f.slowMs) add(`${turnSql.timing('total')} >= ?`, f.slowMs);
  if (f.sessionId) add(`m.session_id = ?`, f.sessionId);
  if (f.text) add(`(m.message ILIKE ? OR EXISTS (SELECT 1 FROM ai_messages i WHERE i.id = m.parent_id AND i.message ILIKE ?))`, `%${f.text}%`);
  return w.join(' AND ');
}

/* ── Read ──────────────────────────────────────────────────────────────────── */

/** Columns readTurn() expects, over ai_messages AS m. */
export const TURN_COLUMNS = `m.id, m.session_id, m.contact_number, m.intent, m.stage, m.message AS reply, m.created_at,
  m.meta->'loop' AS loop, m.meta->>'trace_id' AS trace_id,
  (SELECT i.message FROM ai_messages i WHERE i.id = m.parent_id) AS user_text`;

/** A stored loop record in the current shape. */
export function upgradeRecord(loop) {
  if (!loop || typeof loop !== 'object') return loop ?? null;
  const out = { ...loop };
  if (!Array.isArray(out.tools)) out.tools = [];
  if (!Array.isArray(out.guards)) out.guards = [];
  if (out.outcome?.awaiting === 'slots') out.outcome = { ...out.outcome, awaiting: 'slot' };
  return out;
}

/** One row selected with TURN_COLUMNS, as the current record shape. */
export function readTurn(row) {
  if (!row) return null;
  const turn = { ...row, created_at: Number(row.created_at) };
  if ('loop' in row) turn.loop = upgradeRecord(row.loop);
  return turn;
}

/** 'answered' | 'asked' | 'fallback' for a reply's stage and what it waits for. */
export const outcomeOf = (stage, awaiting) => (stage === 'fallback' || stage === 'handoff' ? 'fallback' : awaiting ? 'asked' : 'answered');

const words = (v) => String(v || '').replaceAll('_', ' ');

/** A short label for what a pipeline stage did, from its recorded outcome (pipeline/index.js). */
export function stageOutcomeLabel(stage, o) {
  if (o == null) return 'done';
  if (typeof o !== 'object') return String(o).slice(0, 60);
  switch (stage) {
    case 'context': return `${o.flow || 'open'} flow${o.pending ? ', pending yes/no' : ''}${o.context && o.context !== 'empty' ? `, context from ${o.context}` : ''}`;
    case 'understand': return o.confidence === 0 || o.confidence == null ? `${words(o.action) || 'no action'}, no confidence` : words(o.action) || 'classified';
    case 'plan': return o.reason ? words(o.reason) : o.missing?.length ? `missing ${o.missing.slice(0, 2).join(', ')}` : words(o.action) || 'planned';
    case 'clarify': return o.confirm ? 'asked to confirm' : o.action === 'ask' ? 'asked for details' : o.tools?.length ? `go ahead with ${o.tools.length} tool${o.tools.length === 1 ? '' : 's'}` : words(o.action) || 'go ahead';
    case 'process': return o.tools?.length ? `${o.tools.length} tool${o.tools.length === 1 ? '' : 's'}${o.tools.some?.((t) => t?.ok === false) ? ', one failed' : ''}` : 'no tools';
    case 'respond': return `${words(o.stage) || 'reply'}${o.awaiting ? `, waiting for ${words(o.awaiting)}` : ''}${o.template ? ', template' : ''}`;
    case 'guard': return o.templated ? 'rendered from template' : o.dropped ? `dropped ${o.dropped} unverified value${o.dropped === 1 ? '' : 's'}` : 'reply kept';
    case 'next': return o.next_intent ? 'next intent predicted' : 'no next intent';
    default: return Object.entries(o).filter(([, v]) => v != null && v !== '').slice(0, 2).map(([k, v]) => `${k} ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(', ').slice(0, 60) || 'done';
  }
}

const RATING = { up: 'good', like: 'good', good: 'good', down: 'bad', dislike: 'bad', bad: 'bad', correction: 'correction' };
/** The Rating on a Turn ('good' | 'bad' | 'correction' | null), from its stored meta. */
export function ratingOf(meta) {
  const raw = meta?.feedback && typeof meta.feedback === 'object' ? meta.feedback.feedback : meta?.feedback;
  return RATING[raw] || null;
}

/**
 * What callers read from one Turn's stored meta, in the current shape: its Channel and
 * Answer mode, routing, memory used, outcome, tools, Rating, alternatives, and the debug
 * detail (the session before the turn, the saved compose prompt).
 */
export function turnFacts(meta) {
  const m = meta || {};
  const loop = upgradeRecord(m.loop) || {};
  const compose = m.analysis?.compose || {};
  const tools = loop.tools || [];
  return {
    hasRecord: Boolean(m.loop),
    channel: loop.channel ?? null,
    answerMode: loop.mode ?? null,
    intent: loop.route?.intent ?? null,
    scope: loop.route?.scope ?? null,
    memory: loop.memory ?? null,
    outcome: loop.outcome ?? null,
    timings: loop.timings ?? null,
    tools,
    wrotePos: tools.some((t) => t?.write && t?.ok),
    rating: ratingOf(m),
    superseded: Boolean(m.superseded_by),
    alternatives: Array.isArray(m.alternatives) ? m.alternatives : [],
    sessionBefore: m.analysis?.session?.before ?? null,
    compose: { trace: compose.trace ?? null, stage: compose.stage ?? null, awaiting: compose.awaiting ?? null },
    traceId: m.trace_id || m.analysis?.trace_id || null,
    debug: m.analysis ?? null,
    legacyTrace: m.trace ?? null,
  };
}

/** Whether a Turn on this Channel counts as a customer conversation. */
export const isCustomerChannel = (channel) => channel == null || CUSTOMER_CHANNELS.includes(channel);

/**
 * One Turn as Studio shows it, from a row selected with TURN_COLUMNS plus `m.meta AS meta`:
 * what the customer said, the reply and its outcome, each pipeline stage with a label,
 * the tools with whether they write, the checks that changed the reply, and its Rating.
 */
export function turnView(row) {
  const turn = readTurn(row);
  if (!turn) return null;
  const loop = turn.loop || {};
  const meta = row.meta || {};
  return {
    id: turn.id,
    session_id: turn.session_id,
    created_at: turn.created_at,
    channel: loop.channel ?? null,
    counted: isCustomerChannel(loop.channel ?? null) && !meta.superseded_by,
    superseded_by: meta.superseded_by || null,
    answer_mode: loop.mode ?? null,
    user_text: turn.user_text ?? null,
    reply: turn.reply ?? null,
    intent: turn.intent ?? null,
    confidence: loop.route?.confidence ?? null,
    routed_by: loop.route?.routed_by ?? null,
    outcome: outcomeOf(turn.stage, loop.outcome?.awaiting),
    awaiting: loop.outcome?.awaiting ?? null,
    stages: (loop.pipeline || []).map((p) => ({ stage: p.stage, ms: p.ms ?? null, label: stageOutcomeLabel(p.stage, p.outcome) })),
    tools: (loop.tools || []).map((t) => ({ tool: t.tool, ok: t.ok !== false, write: Boolean(t.write ?? getTool(t.tool)?.write), error: t.error ?? null, ms: t.ms ?? null })),
    guards: loop.guards || [],
    total_ms: loop.timings?.total ?? null,
    rating: ratingOf(meta),
    trace_id: turn.trace_id ?? null,
  };
}

const CSV_STAGES = ['total', 'customer', 'retrieve', 'classify', 'agent', 'compose', 'persist'];
const csvCell = (v) => {
  if (v == null) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Rows selected with TURN_COLUMNS, as CSV text with a header line. */
export function turnsCsv(rows) {
  const header = ['created_at', 'turn_id', 'session_id', 'channel', 'user_text', 'reply', 'intent', 'classifier_intent', 'action',
    'confidence', 'routed_by', 'flow_mode', 'stage', 'awaiting', ...CSV_STAGES.map((s) => `ms_${s}`), 'tools', 'tools_failed',
    'guards', 'confirm_awaiting', 'confirm_decision', 'lang_in', 'lang_out', 'lang_match', 'promoted', 'knowledge', 'examples',
    'classify_model', 'compose_model', 'trace_id'];
  const lines = [header.join(',')];
  for (const row of rows) {
    const r = readTurn(row);
    const l = r.loop || {};
    lines.push([
      new Date(r.created_at).toISOString(), r.id, r.session_id, l.channel, r.user_text, r.reply, r.intent,
      l.route?.classifier_intent, l.route?.action, l.route?.confidence, l.route?.routed_by, l.route?.flow_mode,
      r.stage, l.outcome?.awaiting, ...CSV_STAGES.map((s) => l.timings?.[s]),
      (l.tools || []).map((t) => `${t.tool}:${t.ok ? 'ok' : 'fail'}`).join(' '),
      (l.tools || []).filter((t) => !t.ok).map((t) => `${t.tool}: ${t.error}`).join(' | '),
      (l.guards || []).join(' '), l.confirmation?.awaiting, l.confirmation?.decision,
      l.language?.in, l.language?.out, l.language?.match,
      l.retrieval?.promoted, l.retrieval?.knowledge, l.retrieval?.examples,
      l.models?.classify, l.models?.compose, r.trace_id,
    ].map(csvCell).join(','));
  }
  return lines.join('\n');
}
