// Pipeline stage: next. Moved verbatim from runAgentChat (Studio v2 phase 3).
import { getTool } from '../../tools/index.js';
import { dropRequestSlots, isTerminalIntent, buildAgentAnalysis } from './support.js';
import { persistAndReturn } from './persist.js';

/**
 * Next: settle stage and waiting state, drop per-request slots after a write, predict
 * the next intent and persist the turn.
 */
export async function next(state) {
  let { customerId, returnTrace, t0, timings, traceId, trace, session, inbound, snapshot, customer, scope, cls, resolvedIntentRow, mergedSlots, intentTable, turnBefore, ctxAccum, models, ragResult, flowMode, allowedIntents, resolvedMode, effectiveAction, agentResult, toolRuns, composed, analysis, stage, pendingAction, finalAwaiting, wroteOk, response } = state;
  try {
    /* ── 16. Persist ── */
    analysis = buildAgentAnalysis({
      intent: resolvedIntentRow, scope, cls, agentResult,
      ragResult, flowMode: resolvedMode, models, timings, t0,
      composed, turnBefore,
    });

    stage = composed.stage || (
      effectiveAction === 'ask' ? 'ask'
      : effectiveAction === 'confirm' ? 'confirm'
      : effectiveAction === 'handoff' ? 'handoff'
      : agentResult.iterations > 0 ? 'proceed'
      : 'respond'
    );
    pendingAction = composed.awaiting === 'confirmation'
      ? {
          intent: resolvedIntentRow.name,
          tool: resolvedIntentRow.tool_name || null,
          args: cls.toolArgs || {},
          slots: mergedSlots,
          summary: resolvedIntentRow.description || resolvedIntentRow.name,
        }
      : null;

    finalAwaiting = composed.awaiting || null;
    // A write that went through ends that request: its per-order slots (quantity, size,
    // schedule…) must not carry into the customer's next order. Who they are and where
    // they live stays.
    wroteOk = (agentResult.toolRuns || []).some((run) => run.ok && getTool(run.tool)?.write);
    if (wroteOk) mergedSlots = dropRequestSlots(mergedSlots, resolvedIntentRow);
    response = await persistAndReturn({
      traceId, session, inbound, timings, t0, trace,
      turnBefore,
      intentName: resolvedIntentRow.name, scope, reply: composed.reply, stage,
      awaiting: finalAwaiting,
      confidence: cls?.confidence ?? 1, slots: mergedSlots,
      pendingAction,
      toolRuns: agentResult.toolRuns, analysis, customerSnapshot: snapshot,
      customerId: customer?.id || session.customer_id || customerId || null,
      intentTable, isTerminal: isTerminalIntent(resolvedIntentRow), returnTrace,
      allowedIntentNames: new Set(allowedIntents.map((intent) => intent.name)),
      ragResult, classification: cls, composed, contextAccum: ctxAccum,
    });
  } finally {
    Object.assign(state, { customerId, returnTrace, t0, timings, traceId, trace, session, inbound, snapshot, customer, scope, cls, resolvedIntentRow, mergedSlots, intentTable, turnBefore, ctxAccum, models, ragResult, flowMode, allowedIntents, resolvedMode, effectiveAction, agentResult, toolRuns, composed, analysis, stage, pendingAction, finalAwaiting, wroteOk, response });
  }
}
