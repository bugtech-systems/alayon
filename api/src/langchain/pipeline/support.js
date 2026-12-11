// Constants and helpers shared by the pipeline stages (moved from langchainAgent.js).
import { openLedger, storedLedger } from '../../session/slots.js';
import { turnMeta } from '../../turns/turnRecord.js';
import { q, nowMs, currentTenant } from '../../db.js';
import { cached } from '../../runtime/cache.js';
import { intentRows } from '../../intents/intent.js';
import { id } from '../../utils/ids.js';
import { config } from '../../config.js';
import { log } from '../logger.js';
import { updateSession } from '../session.js';
import { SCOPES } from '../scopeRouter.js';
import { toolsCatalog, getTool } from '../../tools/index.js';
import { getIntentPrimaryToolName, getIntentToolNames } from '../intentConfig.js';
import { normalizeRuntimeSettings } from '../runtimeSettings.js';
import { summarizeToolArguments } from '../slotTools.js';

export const DEFAULT_INTENT = 'help_menu';
/** Words that mean the customer is ordering, not just asking a price. */
export const ORDER_WORDS = /\b(order|mag-?order|pa-?order|o-?order|pa-?deliver|deliver|ideliver|i-?deliver|padala|pahatid|bili|bibili|kuha|kukuha|pa-?refill|magpa-?refill)\b/i;
export const normalizeSlotNames = (schema) => (Array.isArray(schema) ? schema : [])
  .map((slot) => (typeof slot === 'string' ? slot : slot?.name)).filter(Boolean);
export const DEFAULT_SCOPE  = SCOPES?.general || 'general';
export const LEGACY_INTENT_ALIASES = Object.freeze({
  alayon_help: 'help_menu',
  alayon_fallback: 'fallback',
  water_order_start: 'order_place',
  account_summary: 'account_check',
  subscription_start: 'subscribe_optin',
});
export const LEGACY_TOOL_ALIASES = Object.freeze({
  create_order: 'order_create',
  get_order: 'order_status',
  cancel_order: 'order_cancel',
  get_account_details: 'customer_account',
  get_account_balance: 'customer_account',
});


export const KEEP_AFTER_WRITE = new Set([
  'phone', 'contact_number', 'customer_id', 'first_name', 'last_name', 'name',
  'is_subscribed', 'address', 'barangay', 'municipality', 'landmark',
]);

/** The Turn's slot ledger (session/slots.js); opened from the session when a stage runs on its own. */
export function ledgerOf(state) {
  if (!state.ledger) {
    state.ledger = openLedger(storedLedger(state.session || {}), { session: state.session, contactNumber: state.contactNumber, customer: state.customer });
  }
  return state.ledger;
}

/** The slots a write ends: the intent's own details, not who the customer is or where they live. */
export function requestSlots(intentRow) {
  return (Array.isArray(intentRow?.slot_schema) ? intentRow.slot_schema : [])
    .map((slot) => (typeof slot === 'string' ? slot : slot?.name))
    .filter((key) => key && !KEEP_AFTER_WRITE.has(key));
}

export function dropRequestSlots(slots = {}, intentRow) {
  const declared = (Array.isArray(intentRow?.slot_schema) ? intentRow.slot_schema : [])
    .map((slot) => (typeof slot === 'string' ? slot : slot?.name))
    .filter(Boolean);
  const out = { ...slots };
  for (const key of declared) if (!KEEP_AFTER_WRITE.has(key)) delete out[key];
  return out;
}

export function uniqueNames(rows = []) {
  const seen = new Set();
  for (const r of rows) if (r?.intent && !seen.has(r.intent)) seen.add(r.intent);
  return [...seen];
}

export function hasClassifierOverride(overrides = {}) {
  return Boolean(overrides.classify_model || overrides.classifyModel);
}

export function hasIntentClassifier(intent) {
  const metadata = intent?.metadata || {};
  return Boolean(
    intent?.classify_model || intent?.classify_model_name || intent?.model_name
    || metadata.classify_model_name || metadata.classify_model
    || intent?.system_prompt || intent?.response_template
    || metadata.system_prompt || metadata.response_template,
  );
}

export function modelIdentity(model) {
  return model?.model_name || model?.name || null;
}

export function restrictToolArguments(toolName, args = {}) {
  if (!toolName) return {};
  const properties = getTool(toolName)?.parameters?.properties || {};
  return Object.fromEntries(Object.entries(args).filter(([name]) =>
    Object.prototype.hasOwnProperty.call(properties, name)));
}

export function isConfirmationRequired(intentRow, cls) {
  const meta = intentRow?.metadata || {};
  return cls?.requiresConfirmation === true
      || intentRow?.confirmation_required === true
      || meta.confirmation_required === true
      || intentRow?.needs_confirmation === true
      || meta.needs_confirmation === true;
}

export function intentRequiresTool(intentRow) {
  const meta = intentRow?.metadata || {};
  return intentRow?.requires_tool === true || meta.requires_tool === true
    || getIntentPrimaryToolName(intentRow) != null;
}

export function buildConfirmationSummary({ intent, toolName, args, required }) {
  if (!required) return null;
  const summary = summarizeToolArguments(args)
    .split(', ')
    .map((item) => item.replace(/^([^=]+)=/, (_, name) => `${String(name).replace(/_/g, ' ')}: `))
    .join(', ');
  const metadata = intent?.metadata || {};
  const template = intent?.confirmation_summary || metadata.confirmation_summary;
  const description = template
    ? String(template).replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, key) => args?.[key] ?? '')
    : intent?.description || intent?.name || 'this request';
  return `${description}${summary ? ` with ${summary}` : ''}`;
}

export function uniqueMissingSlots(items = []) {
  const seen = new Set();
  return items.filter((item) => {
    const name = typeof item === 'string' ? item : item?.name;
    if (!name || seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

export function isTerminalIntent(intentRow) {
  const meta = intentRow?.metadata || {};
  return intentRow?.is_terminal === true
    || intentRow?.terminal === true
    || meta.is_terminal === true
    || meta.terminal === true;
}

export function resolveIntentTools({ resolvedIntentRow, skipTools }) {
  if (skipTools) return [];
  const allowed = new Set(getIntentToolNames(resolvedIntentRow));
  return toolsCatalog().filter((tool) => allowed.has(tool.name));
}

export function synthIntent(name, scope) {
  return {
    name: name || DEFAULT_INTENT, scope: scope || DEFAULT_SCOPE,
    slot_schema: [], tool_name: null, next_intents: [],
    flow_mode: 'open', needs_confirmation: false, is_terminal: false, metadata: {},
  };
}

/**
 * An Intent row the Turn may route to: not deleted or retired. Which statuses were loaded at all
 * (live only, or drafts too) is the Turn policy's call, so a draft in the table is usable.
 */
export function usableIntent(row) {
  return Boolean(row && !row.deleted_at && (row.status ? row.status !== 'retired' : row.is_active !== false));
}

export function resolveNextIntentForTerminal({ intentRow, currentScope, allIntents, allowedIntentNames = null }) {
  if (!intentRow) return null;
  const byName = new Map(allIntents.map((i) => [i?.name, i]));
  const candidates = [];
  for (const raw of parseNextIntentList(intentRow.next_intents)) {
    const name = typeof raw === 'string' ? raw : raw?.name;
    if (!name) continue;
    if (allowedIntentNames && !allowedIntentNames.has(name)) continue;
    const row = byName.get(name);
    if (!usableIntent(row)) continue;
    candidates.push(row);
  }
  return candidates
    .sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0))
    .at(0) || null;
}

export function resolvePredictedNextIntent({
  completedIntentRow, completedIntentName, completedScope, intentTable = [],
  allowedIntentNames = null, classification, ragResult, awaiting, isTerminal,
}) {
  const byName = new Map(intentTable.map((row) => [row?.name, row]));
  const current = completedIntentRow || { name: completedIntentName, scope: completedScope };
  const isAllowed = (name) => !allowedIntentNames || allowedIntentNames.has(name);
  const activeRow = (name) => {
    if (!name || !isAllowed(name)) return null;
    const row = byName.get(name);
    return usableIntent(row) ? row : null;
  };

  if (awaiting) return { row: current, source: 'pending_interaction' };

  if (isTerminal && completedIntentRow) {
    const configured = resolveNextIntentForTerminal({
      intentRow: completedIntentRow,
      currentScope: completedScope,
      allIntents: intentTable,
      allowedIntentNames,
    });
    if (configured) return { row: configured, source: 'intent_transition' };
  }

  const classified = activeRow(classification?.nextIntent);
  if (classified && (!isTerminal || classified.name !== completedIntentName)) {
    return { row: classified, source: 'classifier' };
  }

  const ragCandidate = [...(ragResult?.nextIntentCandidates || [])]
    .sort((a, b) => Number(b?.score || 0) - Number(a?.score || 0))
    .map((candidate) => activeRow(candidate?.intent))
    .find((row) => row && (!isTerminal || row.name !== completedIntentName));
  if (ragCandidate) return { row: ragCandidate, source: 'rag_transition' };

  if (isTerminal) {
    const fallback = intentTable.find((row) =>
      row?.name === DEFAULT_INTENT && usableIntent(row),
    );
    return {
      row: fallback || { name: DEFAULT_INTENT, scope: completedScope },
      source: 'terminal_fallback',
    };
  }

  return { row: current, source: classified ? 'classifier_continuation' : 'current_intent' };
}

export function parseNextIntentList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }
  return [];
}

export function pickMeaningfulRun(runs = []) {
  if (!runs.length) return null;
  for (let i = runs.length - 1; i >= 0; i--) if (runs[i]?.ok === false) return normalizeRun(runs[i]);
  for (let i = runs.length - 1; i >= 0; i--) if (runs[i]?.ok === true && runs[i]?.data) return normalizeRun(runs[i]);
  return normalizeRun(runs[runs.length - 1]);
}

export function normalizeRun(run) {
  if (!run) return null;
  const result = run.result || run.data || { ok: run.ok, message: run.message || run.error || null, data: run.data || null };
  return {
    tool: run.tool || run.name || null, ok: run.ok !== false,
    call: run.call || run.toolCall || { name: run.tool, args: run.args || {} },
    result, error: run.error || null,
  };
}

export function buildToolContext(runs = []) {
  if (!runs.length) return null;
  const normalized = runs.map((r, i) => {
    const n = normalizeRun(r);
    return {
      step: i + 1,
      tool: n.tool,
      ok: n.ok,
      message: n.result?.message || n.error || null,
      data: n.result?.data ?? n.data ?? null,
    };
  });
  const lastWithData = [...normalized].reverse().find((run) => run.ok && run.data != null);
  return { runs: normalized, fields: lastWithData?.data || {} };
}

export function buildAgentAnalysis({ intent, scope, cls, agentResult, ragResult, flowMode, models, timings, t0, composed, turnBefore }) {
  const runs = agentResult?.toolRuns || [];
  const last = runs.length ? runs[runs.length - 1] : null;
  return {
    version: 15, mode: 'langchain_agent',
    intent: {
      name: intent?.name, scope: intent?.scope || scope,
      next_intent_prediction: cls?.nextIntent || null,
      flow_mode: flowMode,
      is_terminal: isTerminalIntent(intent),
      tool_name: getIntentPrimaryToolName(intent),
      tool_names: getIntentToolNames(intent),
      requires_tool: intentRequiresTool(intent),
      required_slots: Array.isArray(intent?.slot_schema)
        ? intent.slot_schema.filter((slot) => slot?.required).map((slot) => slot.name)
        : [],
      response_template: intent?.response_template || null,
      classifier_pick: cls?.intent || null,
      classifier_confidence: cls?.confidence ?? null,
      ambiguous: cls?.ambiguous ?? false,
      candidate_score_gap: cls?.trace?.candidate_score_gap ?? null,
      turn_relation: cls?.turnRelation || null,
      requires_confirmation: isConfirmationRequired(intent, cls),
    },
    classification: {
      confidence: cls?.confidence ?? 0,
      next_intent: cls?.nextIntent || null,
      reason: cls?.reason || '', action: cls?.action || null,
      tool_name: cls?.toolName || null,
      allowed: cls?.trace?.allowed || [],
      allowed_tools: cls?.trace?.allowed_tools || [],
      structured_count: cls?.trace?.structured_count || 0,
      promoted_count: cls?.trace?.promoted_count || 0,
      knowledge_count: cls?.trace?.knowledge_count || 0,
      model: cls?.trace?.model || null,
      prompt_version: cls?.trace?.prompt_version || null,
      system_prompt: cls?.trace?.system_prompt || null,
      user_payload: cls?.trace?.user_payload || null,
      raw_output: cls?.trace?.raw_output || null,
      slots_update: cls?.slotsUpdate || {},
      slots_remove: cls?.slotsRemove || [],
      slot_rejections: cls?.slotRejections || [],
      missing_slots: cls?.missingSlots || [],
      tool_arguments: cls?.toolArgs || {},
      missing_tool_arguments: cls?.missingToolArgs || [],
    },
    models: {
      classify: models?.classify?.model_name || models?.classify?.name || null,
      classify_alias: models?.classify?.name || null,
      compose:  models?.compose?.model_name || models?.compose?.name || null,
      compose_alias: models?.compose?.name || null,
      fallback: models?.fallback?.model_name || models?.fallback?.name || null,
    },
    tools: {
      count: runs.length,
      chain: runs.map((r) => ({ tool: r.tool, ok: r.ok, depth: r.depth })),
      final: last
        ? { tool: last.tool, ok: last.ok, status: last.ok ? 'success' : 'failure',
            message: last?.result?.message || last?.message || last?.error || null,
            error: last.error || null }
        : null,
    },
    rag: {
      promoted_count: ragResult?.promoted?.length || 0,
      knowledge_count: ragResult?.knowledge?.length || 0,
      example_count: ragResult?.examples?.length || 0,
      next_intent_candidates: (ragResult?.nextIntentCandidates || []).slice(0, 5),
      prefix: ragResult?.prefix || null,
    },
    agent: { iterations: agentResult?.iterations || 0, model: agentResult?.trace?.model || null },
    compose: composed ? {
      stage: composed.stage || null,
      awaiting: composed.awaiting || null,
      reply: composed.reply || '',
      trace: composed.trace || null,
    } : null,
    session: {
      before: captureSessionState(turnBefore || {}),
      previous_intent: turnBefore?.current_intent || null,
      current_intent: intent?.name || null,
      scope,
    },
    timings: { ...timings, total_ms: Date.now() - t0 },
  };
}

/* ── Persistence — same as your current version, unchanged ── */
export async function handleFatal({ err, session, scope, inbound, traceId, timings, t0, trace, returnTrace, L, turnBefore }) {
  L.error('agent.turn.fatal', { error: String(err?.message || err) });
  const fallbackReply = 'Pasensya na po, may kaunting aberya sa amin ngayon. Maari po bang ulitin ninyo ang huling mensahe? Salamat po.';
  if (session) {
    try {
      await updateSession(session.id, {
        current_intent: turnBefore
          ? turnBefore.current_intent
          : (session.current_intent || DEFAULT_INTENT),
        current_scope: turnBefore
          ? turnBefore.current_scope
          : (scope || session.current_scope || DEFAULT_SCOPE),
        prev_intent: turnBefore
          ? turnBefore.prev_intent
          : (session.prev_intent || null),
        next_intent: turnBefore ? turnBefore.next_intent : (session.next_intent || null),
        next_scope: turnBefore ? turnBefore.next_scope : (session.next_scope || null),
        slots: session.slots || {}, last_stage: 'fallback', awaiting: null,
        pending_action: null,
        turn_count: (session.turn_count || 0) + 1, last_active_at: nowMs(),
        metadata: {
          ...asObject(session.metadata),
          last_turn: {
            trace_id: traceId,
            previous_intent: turnBefore?.current_intent || null,
            current_intent: turnBefore?.current_intent || DEFAULT_INTENT,
            next_intent: turnBefore?.next_intent || null,
            next_scope: turnBefore?.next_scope || null,
            scope: turnBefore?.current_scope || scope || session.current_scope || DEFAULT_SCOPE,
            stage: 'fallback',
            error: String(err?.message || err).slice(0, 240),
            at: nowMs(),
          },
        },
      });
      if (inbound) {
        await insertMessage({
          sessionId: session.id, conversationId: session.conversation_id,
          contactNumber: session.contact_number, customerId: session.customer_id,
          direction: 'out', message: fallbackReply,
          intent: turnBefore?.current_intent || session.current_intent || DEFAULT_INTENT,
          stage: 'fallback', passNo: 2, parentId: inbound?.id || null,
          meta: turnMeta({ traceId, mode: 'langchain', error: String(err?.message || err), fatal: String(err?.message || err), record: {
            trace, timings: { ...timings, total: Date.now() - t0 },
            userText: inbound?.message || '', reply: fallbackReply, stage: 'fallback', channel: trace?.channel,
          } }),
        });
      }
    } catch (persistErr) {
      L.error('agent.persist_failed', { error: String(persistErr?.message || persistErr) });
    }
  }
  return {
    ok: true,
    error: true, reply: fallbackReply,
    intent: turnBefore?.current_intent || session?.current_intent || DEFAULT_INTENT,
    next_intent: turnBefore?.next_intent || null,
    next_scope: turnBefore?.next_scope || null,
    scope: turnBefore?.current_scope || scope || DEFAULT_SCOPE, stage: 'fallback',
    trace_id: traceId, timings, duration_ms: Date.now() - t0,
    trace: returnTrace ? { ...trace, finished_at: Date.now(), timings, error: String(err?.message || err) } : undefined,
  };
}

export function captureSessionState(session) {
  return {
    id: session?.id || null,
    turn_count: Number(session?.turn_count || 0),
    current_scope: session?.current_scope || null,
    current_intent: session?.current_intent || null,
    prev_intent: session?.prev_intent || null,
    next_intent: session?.next_intent || null,
    next_scope: session?.next_scope || null,
    awaiting: session?.awaiting || null,
    pending_action: normalizePendingAction(session?.pending_action),
    slots: asObject(session?.slots),
  };
}

export function summarizeSession(session) {
  if (!session) return null;
  return {
    id: session.id || null,
    turn_count: Number(session.turn_count || 0),
    current_scope: session.current_scope || null,
    current_intent: session.current_intent || null,
    prev_intent: session.prev_intent || null,
    next_intent: session.next_intent || null,
    next_scope: session.next_scope || null,
    awaiting: session.awaiting || null,
    pending_action: normalizePendingAction(session.pending_action),
    slots: asObject(session.slots),
    last_confidence: session.last_confidence ?? null,
    last_stage: session.last_stage || null,
  };
}

export function buildTurnContext(session) {
  const history = session?.flow_state?.turn_context;
  return Array.isArray(history) ? history.slice(-6) : [];
}

export function normalizePendingAction(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* legacy string tool name */ }
    return { tool: value, args: {} };
  }
  return null;
}

export function resolveConfirmationDecision(text, pendingAction, intent = null) {
  if (!pendingAction) return null;
  const s = String(text || '').trim().toLowerCase();
  if (!s) return null;
  if (intent?.metadata?.requires_exact_token === true) {
    if (/^confirm$/.test(s)) return 'proceed';
    if (/^cancel$/.test(s)) return 'cancel';
    return 'clarify';
  }
  // Leading fillers ("ay", "ah", "sige po", "hmm") do not change the answer.
  const t = s.replace(/^(?:ay|ah|ahh|eh|uhm?|hmm+|naku|ay naku|ok so)[\s,.!]+/, '');
  // A change of mind anywhere in the message wins over a leading "sige"/"ok"
  // ("Ay hindi na po pala", "sige, wag na lang", "ok mamaya na lang").
  if (/\b(hindi na|di na|wag na|huwag na|ayaw ko na|ayoko na|no thanks|never ?mind|nevermind|saka na|mamaya na lang|next time na lang|hindi ko na kailangan)\b/.test(t)) {
    return 'cancel';
  }
  if (/^(yes|y|yup|yep|oo|opo|oho|sige|go|confirm|confirmed|tuloy|ituloy|okay|ok|g)\b/.test(t)) {
    return 'proceed';
  }
  if (/^(no|n|nope|hindi|cancel|cancelled|stop|wag|huwag|ayaw|ayoko|di)\b/.test(t)) {
    return 'cancel';
  }
  return 'clarify';
}

export function asObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  }
  return {};
}

export function makeLogger(traceId, base = {}) {
  const emit = (level, event, payload = {}) => {
    try { (log[level] || log.info)({ event, trace_id: traceId, ...base, ...payload }); } catch { /* */ }
  };
  return {
    traceId,
    info:  (e, p) => emit('info',  e, p),
    warn:  (e, p) => emit('warn',  e, p),
    debug: (e, p) => emit('debug', e, p),
    error: (e, p) => emit('error', e, p),
  };
}

export async function loadSettings() {
  const row = await cached(currentTenant(), 'ai_settings', 30, async () =>
    (await q(`SELECT * FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`))[0] || {});
  return normalizeRuntimeSettings(row, config);
}

/** The Intents this Turn may use: live ones, plus drafts when the Turn policy allows (intents/intent.js). */
export async function loadIntents({ statuses = ['active'] } = {}) {
  const rows = await intentRows({ statuses });
  return rows.map((row) => {
    const declared = row?.tool_name;
    const canonical = LEGACY_TOOL_ALIASES[declared] || declared || null;
    const normalized = {
      ...row,
      metadata: asObject(row?.metadata),
      slot_schema: parseJsonArray(row?.slot_schema),
      next_intents: parseNextIntentList(row?.next_intents),
    };
    if (canonical === declared) return normalized;
    return {
      ...normalized,
      tool_name: canonical,
      metadata: {
        ...normalized.metadata,
        declared_tool_name: declared || null,
        canonical_tool_name: canonical,
      },
    };
  });
}

export function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }
  return [];
}

export async function insertMessage({
  sessionId, conversationId, contactNumber, customerId,
  direction, message, intent, meta, stage, passNo, parentId,
}) {
  const messageId = id(direction === 'in' ? 'msg_in' : 'msg_out');
  const now = nowMs();
  const rows = await q(
    `INSERT INTO ai_messages
       (id, conversation_id, session_id, customer_id, contact_number,
        direction, message, intent, meta, stage, pass_no,
        parent_id, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13)
     RETURNING *`,
    [messageId, conversationId || null, sessionId, customerId || null,
     contactNumber || null, direction, message, intent || null,
     JSON.stringify(meta || {}), stage || null, passNo || 1, parentId || null, now],
  );
  return rows[0];
}
