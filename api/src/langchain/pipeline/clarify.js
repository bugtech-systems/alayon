// Pipeline stage: clarify. Moved verbatim from runAgentChat (Studio v2 phase 3).
import { LEARNING_TOOLS } from '../../tools/learning.js';
import { getIntentPrimaryToolName, getIntentToolSequence } from '../intentConfig.js';
import { summarizeToolArguments } from '../slotTools.js';
import { isConfirmationRequired, intentRequiresTool, buildConfirmationSummary, resolveIntentTools } from './support.js';

/**
 * Clarify or proceed: decide whether the turn asks, confirms or acts, and which tools
 * it may use.
 */
export async function clarify(state) {
  let { overrides, trace, cls, resolvedIntentRow, t, injection, offScope, pendingDecision, candidateIntentTools, confirmationApproved, writeTool, needsConfirmation, awaitingConfirmation, effectiveAction, toolsForPrompt, allowedToolNames } = state;
  try {
    /* ── 12. Confirmation gate ── */
    candidateIntentTools = resolveIntentTools({ resolvedIntentRow, skipTools: false });
    confirmationApproved = pendingDecision === 'proceed';
    writeTool = candidateIntentTools.some((tool) => tool.write);
    // Only a change to POS data waits for the customer's yes. An intent whose tools all only read
    // (a menu, a price, an order's status) answers at once, even when the intent asks to confirm:
    // a yes/no before a lookup only delays the answer, and the reply written while waiting has no data.
    // A procedure that stops at a confirm step still asks.
    const readOnlyTools = candidateIntentTools.length > 0 && !writeTool;
    needsConfirmation = writeTool || cls.procedureConfirm === true
      || (!readOnlyTools && isConfirmationRequired(resolvedIntentRow, cls));
    if (!needsConfirmation && cls.action === 'confirm') cls.action = 'proceed';
    awaitingConfirmation = needsConfirmation
      && !confirmationApproved
      && pendingDecision !== 'cancel'
      && !['ask', 'handoff'].includes(cls.action);

    /* ── 13. Strict tool scoping ── */
    effectiveAction = injection || offScope || state.bareAnswer || state.closing || pendingDecision === 'cancel'
      ? 'respond'
      : awaitingConfirmation
        ? 'confirm'
        : (cls.action || 'respond');
    toolsForPrompt = resolveIntentTools({
      resolvedIntentRow,
      skipTools: overrides.skip_tools
        || injection
        || offScope
        || state.bareAnswer
        || state.closing
        || pendingDecision === 'cancel'
        || ['ask', 'confirm', 'handoff'].includes(effectiveAction),
    });
    allowedToolNames = new Set(toolsForPrompt.map((t) => t.name));
    // Free mode: the agent may also search and draft intents/procedures (drafts only).
    if (overrides.train_mode === 'free' && !overrides.skip_tools && !injection && !offScope
      && pendingDecision !== 'cancel' && !['ask', 'confirm', 'handoff'].includes(effectiveAction)) {
      for (const name of LEARNING_TOOLS) allowedToolNames.add(name);
    }

    trace.stages.confirmation = {
      required: needsConfirmation,
      approved: confirmationApproved,
      awaiting: awaitingConfirmation,
      intent: resolvedIntentRow?.name || null,
      tool: cls.toolName || resolvedIntentRow?.tool_name || null,
      arguments: cls.toolArgs,
      arguments_summary: summarizeToolArguments(cls.toolArgs),
      payload_map: resolvedIntentRow?.tool_payload_map || {},
      missing_arguments: cls.missingToolArgs || [],
      question: awaitingConfirmation
        ? buildConfirmationSummary({ intent: resolvedIntentRow, toolName: cls.toolName, args: cls.toolArgs, required: true })
        : null,
    };

    trace.stages.tools = {
      intent_tool: getIntentPrimaryToolName(resolvedIntentRow),
      configured_sequence: getIntentToolSequence(resolvedIntentRow),
      bound_tools: [...allowedToolNames],
      classifier_suggested: cls.classifierToolName || null,
      classifier_matched_intent: !!cls.toolName && cls.toolName === getIntentPrimaryToolName(resolvedIntentRow),
      requires_tool: intentRequiresTool(resolvedIntentRow),
      arguments: cls.toolArgs,
      arguments_summary: summarizeToolArguments(cls.toolArgs),
      missing_arguments: cls.missingToolArgs || [],
      action: effectiveAction,
    };
  } finally {
    Object.assign(state, { overrides, trace, cls, resolvedIntentRow, t, injection, offScope, pendingDecision, candidateIntentTools, confirmationApproved, writeTool, needsConfirmation, awaitingConfirmation, effectiveAction, toolsForPrompt, allowedToolNames });
  }
}
