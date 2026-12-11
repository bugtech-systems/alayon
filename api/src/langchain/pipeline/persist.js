// Persist a finished turn: session, outbound message, loop record and session context.
import { sessionDialect } from '../loopRecord.js';
import { turnMeta } from '../../turns/turnRecord.js';
import { advanceAccum, buildTurnContext as buildSessionContext, DEFAULT_READ_TTL_S } from '../turnContext.js';
import { saveSessionContext } from '../../runtime/sessionContext.js';
import { nowMs } from '../../db.js';
import { config } from '../../config.js';
import { updateSession, pushReply } from '../session.js';
import { isDuplicate } from '../repeatGuard.js';
import { getTool } from '../../tools/index.js';
import { openLedger, storedLedger } from '../../session/slots.js';
import { DEFAULT_INTENT, DEFAULT_SCOPE, resolvePredictedNextIntent, summarizeSession, asObject, insertMessage } from './support.js';

export async function persistAndReturn({
  traceId, session, inbound, timings, t0, trace,
  intentName, scope, reply, stage, awaiting, confidence, slots, ledger = null,
  pendingAction, toolRuns, analysis, customerSnapshot, intentTable,
  customerId, isTerminal, returnTrace, turnBefore, ragResult, classification, composed,
  allowedIntentNames, contextAccum = null,
}) {
  const t = Date.now();
  let finalReply = String(reply || '').trim();
  if (!finalReply) finalReply = 'Salamat po sa mensahe ninyo. May maitutulong pa po ba ako?';

  const completedIntentName = intentName || session.current_intent || DEFAULT_INTENT;
  const completedIntentRow  = (intentTable || []).find((i) => i?.name === completedIntentName) || null;
  const completedScope = completedIntentRow?.scope || scope || session.current_scope || DEFAULT_SCOPE;

  const predictionResult = resolvePredictedNextIntent({
    completedIntentRow,
    completedIntentName,
    completedScope,
    intentTable: intentTable || [],
    allowedIntentNames,
    classification,
    ragResult,
    awaiting,
    isTerminal,
  });
  const predictedNextIntent = predictionResult.row?.name || completedIntentName;
  const predictedNextScope = predictionResult.row?.scope || completedScope;
  const prediction = {
    intent: predictedNextIntent,
    scope: predictedNextScope,
    source: predictionResult.source,
    confidence: predictionResult.source === 'classifier'
      ? (classification?.confidence ?? null)
      : null,
  };
  trace.stages.next_intent = {
    ...(trace.stages.next_intent || {}),
    next_turn_prediction: prediction,
  };
  const promotion = predictedNextIntent !== completedIntentName
    ? {
      from: completedIntentName,
      to: predictedNextIntent,
      scope_from: completedScope,
      scope_to: predictedNextScope,
      reason: 'predicted_next_turn',
      source: predictionResult.source,
    }
    : null;
  const safeIntent = completedIntentName;
  const safeScope = completedScope;
  const previousIntent = turnBefore?.current_intent || null;
  const previousScope = turnBefore?.current_scope || null;

  trace.duplicate_detected = isDuplicate(session.recent_replies, finalReply);
  const recent = pushReply(session.recent_replies, finalReply, config.guardrails?.maxRepeatLookback || 6);
  // The ledger is saved with the session: values in slots, where each came from and the tool
  // results kept in flow_state (session/slots.js).
  const turnLedger = (ledger || openLedger({ ...storedLedger(session), slots: slots || session.slots || {} }, { session }))
    .hydrate({ contactNumber: session.contact_number });
  const finalSlots = turnLedger.view();
  const ledgerState = turnLedger.toState();

  const flowState = { ...(session.flow_state || {}) };
  if (toolRuns?.length) {
    const lastRun = toolRuns[toolRuns.length - 1];
    flowState.last_tool = {
      tool: lastRun.tool, ok: lastRun.ok, at: Date.now(),
      status: lastRun.ok ? 'success' : 'failure',
      message: lastRun?.result?.message || lastRun?.message || null,
      fields: lastRun.result?.data || lastRun.data || {}, chain_depth: toolRuns.length,
    };
  }
  flowState.slot_sources = ledgerState.slot_sources;
  flowState.tool_results = ledgerState.tool_results;
  flowState.agent_mode = 'langchain';
  if (customerSnapshot) flowState.customer_snapshot = customerSnapshot;
  flowState.last_intent_prediction = { ...prediction, at: Date.now() };

  const finalAwaiting      = awaiting || null;
  // The slots this reply asks for: next turn, a bare answer ("3", "slim", "bukas") fills them.
  flowState.awaiting_slots = finalAwaiting === 'slot'
    ? (composed?.awaitingDetail?.slots || composed?.trace?.missing_plan?.slots?.map((s) => s.name) || []).filter(Boolean)
    : [];
  flowState.awaiting_intent = finalAwaiting === 'slot' ? intentName : null;
  const finalPendingAction = finalAwaiting === 'confirmation'
    ? pendingAction
    : null;

  const lastTurn = {
    trace_id: traceId,
    previous_scope: previousScope,
    scope: safeScope,
    previous_intent: previousIntent,
    prev_intent: previousIntent,
    current_intent: safeIntent,
    next_intent: predictedNextIntent,
    next_scope: predictedNextScope,
    next_prediction: prediction,
    completed_intent: completedIntentName,
    stage: stage || 'respond',
    action: classification?.action || null,
    awaiting: finalAwaiting,
    confidence: confidence ?? null,
    turn_relation: classification?.turnRelation || null,
    slots_before: turnBefore?.slots || {},
    slots_update: classification?.slotsUpdate || {},
    slots_removed: classification?.slotsRemove || [],
    slots_rejected: classification?.slotRejections || [],
    slots_after: finalSlots,
    tool_arguments: classification?.toolArgs || {},
    missing_tool_arguments: classification?.missingToolArgs || [],
    rag: {
      prefix: ragResult?.prefix || null,
      promoted_count: ragResult?.promoted?.length || 0,
      knowledge_count: ragResult?.knowledge?.length || 0,
      example_count: ragResult?.examples?.length || 0,
    },
    tools: (toolRuns || []).map((r) => ({
      tool: r.tool || null,
      ok: r.ok !== false,
      args: r.call?.args || r.args || {},
    })),
    response_length: finalReply.length,
    at: nowMs(),
  };
  const sessionMetadata = {
    ...asObject(session.metadata),
    last_turn: lastTurn,
  };
  const turnContext = Array.isArray(flowState.turn_context)
    ? flowState.turn_context.slice(-10)
    : [];
  if (inbound?.message) {
    turnContext.push({
      role: 'user',
      text: String(inbound.message).slice(0, 1000),
      intent: completedIntentName,
      at: nowMs(),
    });
  }
  turnContext.push({
    role: 'assistant',
    text: finalReply.slice(0, 1000),
    intent: safeIntent,
    stage: stage || 'respond',
    at: nowMs(),
  });
  flowState.turn_context = turnContext.slice(-12);
  flowState.last_turn = lastTurn;

  // The session context after this turn: kept in flow_state (durable) and in Redis (hot).
  const turnNo = (session.turn_count || 0) + 1;
  const nextAccum = contextAccum ? advanceAccum(contextAccum, {
    turn: turnNo,
    intent: completedIntentName,
    slotsBefore: turnBefore?.slots || {},
    slotsAfter: finalSlots,
    extracted: classification?.slotsUpdate || {},
    missing: classification?.missingSlots || [],
    outcome: finalAwaiting ? `awaiting ${finalAwaiting}` : (stage || 'respond'),
    toolRuns: (toolRuns || []).map((r) => ({ ...r, write: Boolean(r.write ?? getTool(r.tool || r.call?.name)?.write) })),
    ttlFor: (name) => getTool(name)?.cache_ttl_s ?? DEFAULT_READ_TTL_S,
  }) : null;
  if (nextAccum) flowState.context = nextAccum;

  const updated = await updateSession(session.id, {
    customer_id: customerId || session.customer_id || null,
    // Sessions start as 'english'; follow the customer's own language (Taglish stays Taglish).
    dialect: inbound?.message ? sessionDialect(inbound.message, session.dialect) : session.dialect,
    current_intent: safeIntent, current_scope: safeScope,
    next_intent: predictedNextIntent, next_scope: predictedNextScope,
    prev_intent: previousIntent, slots: finalSlots,
    awaiting: finalAwaiting, last_stage: stage || 'respond',
    turn_count: (session.turn_count || 0) + 1, last_confidence: confidence ?? 0,
    recent_replies: recent, last_active_at: nowMs(),
    pending_action: finalPendingAction, flow_state: flowState,
    metadata: sessionMetadata,
  });

  trace.stages.session_after = summarizeSession(updated);
  if (nextAccum) await saveSessionContext(session.id, nextAccum).catch(() => {});
  trace.stages.response = {
    intent: completedIntentName,
    current_intent: safeIntent,
    scope: safeScope,
    next_intent: predictedNextIntent,
    next_scope: predictedNextScope,
    stage: stage || 'respond',
    awaiting: finalAwaiting,
    text: finalReply,
  };

  if (analysis) {
    analysis.intent = { ...(analysis.intent || {}),
      predicted_next_intent: predictedNextIntent,
      predicted_next_scope: predictedNextScope,
      prediction_source: predictionResult.source };
  }

  const outbound = await insertMessage({
    sessionId: session.id, conversationId: session.conversation_id,
    contactNumber: session.contact_number, customerId: session.customer_id,
    direction: 'out', message: finalReply, intent: completedIntentName,
    stage: stage || 'respond', passNo: 2, parentId: inbound?.id || null,
    meta: turnMeta({ traceId, analysis, customerSnapshot, promotion, prediction, record: {
      trace, timings: { ...timings, persist: Date.now() - t, total: Date.now() - t0 },
      toolRuns, userText: inbound?.message || '', reply: finalReply, stage: stage || 'respond',
      awaiting: finalAwaiting, intent: completedIntentName, confidence, channel: trace.channel,
    } }),
  });

  timings.persist = Date.now() - t;
  timings.total = Date.now() - t0;

  const response = {
    ok: true,
    session: updated, inbound, outbound, reply: finalReply,
    intent: completedIntentName, next_intent: predictedNextIntent, scope: safeScope,
    next_scope: predictedNextScope, prediction,
    stage, awaiting: finalAwaiting, confidence,
    candidates: trace?.stages?.classification?.candidates || [],
    slots: updated?.slots || {},
    tool_result: toolRuns?.length ? toolRuns[toolRuns.length - 1] : null,
    tool_runs: toolRuns || [], analysis: analysis || null,
    ai_response: finalReply,
    details: returnTrace ? {
      session_before: turnBefore,
      session_after: summarizeSession(updated),
      scope: { previous: previousScope, current: safeScope, next: predictedNextScope },
      intent: {
        previous: previousIntent, completed: completedIntentName, current: safeIntent,
        next: predictedNextIntent, prediction_source: predictionResult.source,
      },
      rag: ragResult || null,
      classification: classification || null,
      tools: toolRuns || [],
      compose: composed?.trace || null,
      response: finalReply,
    } : undefined,
    promotion: promotion || null, trace_id: traceId, timings,
    // What the next turn will start from (Playground › Context).
    context: nextAccum ? buildSessionContext({
      session: updated, accum: nextAccum, channel: trace.channel,
      intentRow: (intentTable || []).find((i) => i?.name === updated?.current_intent) || null,
    }) : null,
  };
  if (returnTrace) response.trace = { ...trace, finished_at: Date.now(), timings };
  return response;
}
