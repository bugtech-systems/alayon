// Pipeline stage: next. Moved verbatim from runAgentChat (Studio v2 phase 3).
import { getTool } from '../../tools/index.js';
import { ledgerOf, requestSlots, isTerminalIntent, buildAgentAnalysis } from './support.js';
import { persistAndReturn } from './persist.js';

/**
 * Next: settle stage and waiting state, drop per-request slots after a write, predict
 * the next intent before persisting the Turn.
 */
export async function next(state) {
  let { mergedSlots, analysis, stage, pendingAction, finalAwaiting, wroteOk } = state;
  const { resolvedIntentRow, scope, cls, agentResult, ragResult, resolvedMode, models, timings, t0, composed, turnBefore, effectiveAction } = state;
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
    if (wroteOk) {
      ledgerOf(state).remove(requestSlots(resolvedIntentRow), { reason: 'request done' });
      mergedSlots = ledgerOf(state).view();
    }
  } finally {
    Object.assign(state, { mergedSlots, analysis, stage, pendingAction, finalAwaiting, wroteOk });
  }
}

export async function persist(state) {
  const { traceId, session, inbound, timings, t0, trace, turnBefore, resolvedIntentRow,
    scope, composed, stage, finalAwaiting, cls, mergedSlots, pendingAction, agentResult,
    analysis, snapshot, customer, customerId, intentTable, returnTrace, allowedIntents,
    ragResult, ctxAccum } = state;
  state.response = await persistAndReturn({
    traceId, session, inbound, timings, t0, trace,
    turnBefore,
    intentName: resolvedIntentRow.name, scope, reply: composed.reply, stage,
    awaiting: finalAwaiting,
    confidence: cls?.confidence ?? 1, slots: mergedSlots, ledger: ledgerOf(state),
    pendingAction,
    toolRuns: agentResult.toolRuns, analysis, customerSnapshot: snapshot,
    customerId: customer?.id || session.customer_id || customerId || null,
    intentTable, isTerminal: isTerminalIntent(resolvedIntentRow), returnTrace,
    allowedIntentNames: new Set(allowedIntents.map((intent) => intent.name)),
    ragResult, classification: cls, composed, contextAccum: ctxAccum,
  });
}
