// Pipeline stage: respond. Moved verbatim from runAgentChat (Studio v2 phase 3).
import { policyOf } from '../turnPolicy.js';
import { fixedReply } from './fixedReplies.js';
import { composerContextSections } from '../turnContext.js';
import { composeTurn } from '../compose.js';
import { ratedReplies } from '../ratedReplies.js';
import { buildResponsePlan, replyTemplateOf } from '../responsePlan.js';
import { getTool } from '../../tools/index.js';
import { buildConfirmationSummary, pickMeaningfulRun, buildToolContext, buildTurnContext } from './support.js';

/**
 * Respond: compose the customer-facing reply from the tool results, and build the turn's
 * ResponsePlan.
 */
export async function respond(state) {
  let { userText, overrides, timings, trace, session, snapshot, cls, resolvedIntentRow, mergedSlots, turnCtx, settings, t, injection, offScope, composeModel, fallbackModel, ragResult, matchesStrictIntent, strictFallback, awaitingConfirmation, effectiveAction, procedure, agentResult, toolRuns, lastRun, composed, stage } = state;
  try {
    /* ── 15. Compose is always the final user-visible stage ── */
    toolRuns = agentResult.toolRuns || [];
    lastRun = pickMeaningfulRun(toolRuns);
    t = Date.now();
    const fixed = fixedReply({
      userText, injection, bareAnswer: state.bareAnswer, closing: state.closing,
      declined: state.pendingDecision === 'cancel', recentReplies: session.recent_replies || [],
    });
    // Replies staff rated for this intent: the composer writes like the good ones and never
    // like the bad ones (or the ones a trainer passed over).
    const rated = fixed || strictFallback || state.unsureReply || policyOf(state).grounding === 'strict'
      ? null
      : await ratedReplies({ intent: resolvedIntentRow?.name, userText }).catch(() => null);
    composed = fixed ? {
      reply: fixed.reply,
      stage: fixed.kind === 'injection' ? 'fallback' : ['declined', 'closing'].includes(fixed.kind) ? 'respond' : 'clarify',
      awaiting: null,
      trace: { fixed_reply: fixed.kind, ...(fixed.repeat ? { repeated: true } : {}) },
    } : strictFallback && !injection && !offScope ? {
      reply: 'Could you clarify what you need help with and share any relevant details?',
      stage: 'fallback',
      awaiting: null,
      trace: { strict_grounding: false },
    } : state.unsureReply && !injection && !offScope ? {
      // The profile says: when unsure, send the store's fallback text as written.
      reply: state.unsureReply,
      stage: 'fallback',
      awaiting: null,
      trace: { when_unsure: 'fallback' },
    } : await composeTurn({
      userText,
      intent: resolvedIntentRow,
      session,
      mergedSlots,
      missingSlots: cls.missingSlots || [],
      slotSchema: resolvedIntentRow.slot_schema || [],
      action: effectiveAction,
      toolCall: lastRun?.call || null,
      // Keep which tool produced the result (and its error): the composer must know a
      // failed run was a write, and the prompt prints "tool:" and "error:" from it.
      toolResult: lastRun?.result
        ? { tool: lastRun.tool, ...(lastRun.error ? { error: lastRun.error } : {}), ...lastRun.result }
        : lastRun || null,
      toolContext: buildToolContext(toolRuns),
      pendingSummary: buildConfirmationSummary({
        intent: resolvedIntentRow,
        toolName: cls.toolName,
        args: cls.toolArgs,
        required: awaitingConfirmation,
      }),
      promoted: ragResult.promoted,
      knowledge: policyOf(state).grounding === 'strict' ? ragResult.knowledge.filter(matchesStrictIntent) : ragResult.knowledge,
      examples: ragResult.examples,
      rag: ragResult.knowledge,
      recentReplies: session.recent_replies || [],
      turnContext: buildTurnContext(session),
      contextSections: composerContextSections(turnCtx),
      turnRelation: cls.turnRelation,
      settings,
      notes: lastRun?.result?.message || cls.notes || cls.reason || null,
      customerSnapshot: snapshot,
      overrides: {
        model: composeModel?.model_name || composeModel?.name || settings.composeModel,
        temperature: overrides.temperature ?? composeModel?.temperature
          ?? composeModel?.metadata?.default_params?.temperature ?? settings.temperature,
        modelSystemPrompt: composeModel?.system_prompt || null,
        modelOptions: { num_ctx: composeModel?.metadata?.default_params?.num_ctx, top_p: composeModel?.metadata?.default_params?.top_p },
        strictGrounding: policyOf(state).grounding === 'strict',
      },
      recovery: trace.recovery,
      allToolRuns: toolRuns,
      fallbackModelRow: fallbackModel,
      procedure,
      rated,
    });
    timings.compose = Date.now() - t;
    trace.stages.compose = {
      latency_ms: timings.compose,
      ...composed.trace,
      stage: composed.stage,
      awaiting: composed.awaiting,
      awaiting_detail: composed.awaitingDetail,
      reply: composed.reply,
    };

    // The response contract (§10): what the turn did and found. The guard stage checks the
    // found values against their sources and renders the intent's reply template.
    state.responsePlan = buildResponsePlan({
      intent: resolvedIntentRow,
      action: effectiveAction,
      toolRuns,
      answer: composed.reply,
      missingSlots: cls.missingSlots || [],
      awaiting: composed.awaiting,
      confirmArgs: cls.toolArgs,
      toolSpec: (name) => getTool(name),
    });
    state.replyTemplate = replyTemplateOf(resolvedIntentRow);
  } finally {
    Object.assign(state, { userText, overrides, timings, trace, session, snapshot, cls, resolvedIntentRow, mergedSlots, turnCtx, settings, t, injection, offScope, composeModel, fallbackModel, ragResult, matchesStrictIntent, strictFallback, awaitingConfirmation, effectiveAction, procedure, agentResult, toolRuns, lastRun, composed, stage });
  }
}
