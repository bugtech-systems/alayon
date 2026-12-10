// Pipeline stage: understand. Moved verbatim from runAgentChat (Studio v2 phase 3).
import { classifierContextLines } from '../turnContext.js';
import { config } from '../../config.js';
import { classifyTurn } from '../classify.js';
import { extractSlots } from '../extract.js';
import { buildCandidates } from '../candidates.js';
import { toolsCatalog } from '../../tools/index.js';
import { declinedSlots, hydrateContactSlots } from '../sessionSlots.js';
import { resolveModels } from '../models.js';
import { DEFAULT_INTENT, hasClassifierOverride, hasIntentClassifier, modelIdentity, normalizePendingAction } from './support.js';

/**
 * Understand the message: classify intent, action and slots (refined with the chosen
 * intent's own model), apply a pending yes/no, and record the classification.
 */
export async function understand(state) {
  let { contactNumber, userText, overrides, timings, trace, session, snapshot, customer, cls, turnCtx, settings, t, routing, entry, allIntents, intentsByName, currentIntent, classifyModel, isEntryTurn, ragResult, flowMode, allowedIntents, resolvedMode, pendingDecision, forcedRow, classifyInput } = state;
  try {
    /* ── 10. Classify ── */
    t = Date.now();
    // Known contact facts (the texting number) count as filled slots before the
    // classifier decides what is missing, so it never asks for them.
    session.slots = hydrateContactSlots(session.slots, session, contactNumber, customer);
    // A trainer re-running the turn with a chosen intent (Playground "Use this intent"):
    // the classifier only sees that intent, so it still extracts its slots.
    forcedRow = !pendingDecision && overrides.force_intent ? intentsByName.get(String(overrides.force_intent)) : null;
    classifyInput = {
      userText,
      session,
      allowedIntents: forcedRow ? [forcedRow] : allowedIntents,
      currentIntent,
      flowMode: resolvedMode,
      promoted:  ragResult.promoted,
      knowledge: ragResult.knowledge,
      // Retrieved examples steer intent/slot decisions, but are filtered to
      // the server-side allow-list and cannot add a new classifier intent.
      examples: ragResult.examples.filter((example) =>
        allowedIntents.some((allowed) => allowed.name === example?.intent)),
      nextIntentCandidates: ragResult.nextIntentCandidates,
      // On an entry turn the last answered intent is not a default: a small
      // classifier tends to echo FALLBACK_INTENT, which traps the customer in it.
      fallbackIntent: isEntryTurn
        ? DEFAULT_INTENT
        : (session.current_intent || currentIntent?.name || DEFAULT_INTENT),
      customerSnapshot: snapshot,
      tools: overrides.skip_tools ? [] : toolsCatalog(),
      overrides,
      settings,
      allIntents,
      modelRow: classifyModel,
      contextLines: classifierContextLines(turnCtx),
    };
    // A fixed reply (an override attempt, a bare yes/no with nothing pending) needs no intent:
    // skip the classifier, as the sandbox does, instead of spending a model call on it.
    const fixedKind = !pendingDecision && (state.injection ? 'prompt_injection' : state.bareAnswer ? 'bare_answer' : state.closing ? 'closing' : null);
    cls = fixedKind ? skippedClassification(intentsByName.get('alayon_general_assistant') || intentsByName.get(DEFAULT_INTENT) || currentIntent || allIntents[0], fixedKind)
      : await classifyTurn(classifyInput);

    // Confirmation is a state-machine decision, not a semantic guess. The
    // classifier may still provide slots, but it cannot turn a clear "no"
    // into a write operation or make a clear "yes" wait for another prompt.
    if (pendingDecision === 'cancel') {
      cls.action = 'respond';
      cls.requiresConfirmation = false;
      cls.toolName = null;
      cls.toolArgs = {};
      cls.reason = 'customer_cancelled_pending_action';
      // The declined order's details go with it; the customer's own details stay.
      const declined = normalizePendingAction(session.pending_action);
      cls.slotsRemove = [...new Set([...(cls.slotsRemove || []),
        ...declinedSlots(declined?.intent ? intentsByName.get(declined.intent) : null, declined?.args)])];
    } else if (pendingDecision === 'proceed') {
      cls.action = 'proceed';
      cls.requiresConfirmation = false;
      const pending = normalizePendingAction(session.pending_action);
      const pendingIntentRow = pending?.intent
        ? intentsByName.get(pending.intent)
        : null;
      if (pendingIntentRow) {
        cls.intent = pendingIntentRow.name;
        cls.intentRow = pendingIntentRow;
      }
      cls.toolName = pending?.tool || cls.toolName || null;
      cls.toolArgs = pending?.args || cls.toolArgs || {};
    }

    // First-pass routing uses the active/default classifier so it can compare
    // every allowed intent. Refine once with the selected intent's own model
    // and directive when that intent defines one.
    if (!pendingDecision && !hasClassifierOverride(overrides) && cls.intentRow
      && hasIntentClassifier(cls.intentRow)) {
      const selectedModels = await resolveModels({ intent: cls.intentRow, overrides, settings, config });
      const intentPromptChanged = cls.intentRow.name !== currentIntent?.name
        && Boolean(cls.intentRow.system_prompt || cls.intentRow.response_template
          || cls.intentRow.metadata?.system_prompt || cls.intentRow.metadata?.response_template);
      if (modelIdentity(selectedModels.classify) !== modelIdentity(classifyModel) || intentPromptChanged) {
        cls = await classifyTurn({
          ...classifyInput,
          modelRow: selectedModels.classify,
          runtimeIntent: cls.intentRow,
        });
        classifyModel = selectedModels.classify;
      }
    }

    if (forcedRow) {
      cls.intent = forcedRow.name;
      cls.intentRow = forcedRow;
      cls.confidence = 1;
      cls.ambiguous = false;
      cls.reason = 'forced_by_trainer';
      if (cls.action === 'fallback' || cls.action === 'handoff') cls.action = 'proceed';
    }

    timings.classify = Date.now() - t;

    trace.stages.classification = {
      latency_ms: timings.classify,
      model: classifyModel?.model_name || classifyModel?.name || settings.classifyModel || null,
      prompt_version: cls.trace?.prompt_version,
      system_prompt: cls.trace?.system_prompt || null,
      user_payload: cls.trace?.user_payload || null,
      raw_output: cls.trace?.raw_output,
      parsed: {
        intent: cls.intent,
        next_intent: cls.nextIntent || null,
        confidence: cls?.confidence,
        action: cls.action,
        reason: cls.reason,
        turn_relation: cls.turnRelation,
        tool_name: cls.toolName,
        slots_update: cls.slotsUpdate,
        slots_remove: cls.slotsRemove,
        requires_confirmation: cls.requiresConfirmation,
        ambiguous: cls.ambiguous,
        candidate_score_gap: cls.trace?.candidate_score_gap ?? null,
        tool_arguments: cls.toolArgs,
        missing_tool_arguments: cls.missingToolArgs || [],
        slot_rejections: cls.slotRejections || [],
        notes: cls.notes || null,
        missing_slots: cls.missingSlots || [],
        forced: Boolean(forcedRow),
      },
      // Intents the agent nearly picked: shown to trainers, who can re-run with one.
      candidates: buildCandidates({
        classification: { intent: cls.intent, confidence: cls.confidence },
        retrieval: ragResult,
        allowed: allIntents.map((i) => i?.name).filter(Boolean),
      }),
    };

    /* Slots: the Extract role, when the store gave it its own model. The values it finds
     * for the chosen intent's declared slots replace the classifier's for those slots. */
    const extractModel = state.models?.extract || null;
    if (extractModel && !pendingDecision
      && modelIdentity(extractModel) !== modelIdentity(classifyModel) && cls.intentRow) {
      const extracted = await extractSlots({
        userText,
        intentRow: cls.intentRow,
        slots: session.slots,
        contextLines: classifierContextLines(turnCtx),
        evidence: [snapshot, session.contact_number, session.customer_id],
        modelRow: extractModel,
      });
      const classifierSlots = { ...(cls.slotsUpdate || {}) };
      cls.slotsUpdate = { ...classifierSlots, ...extracted.values };
      cls.slotRejections = [...(cls.slotRejections || []), ...extracted.rejected];
      trace.stages.extraction = {
        ...extracted.trace,
        intent: cls.intentRow.name,
        values: extracted.values,
        rejected: extracted.rejected,
        classifier_values: classifierSlots,
      };
      if (trace.stages.classification?.parsed) trace.stages.classification.parsed.slots_update = cls.slotsUpdate;
      timings.extract = extracted.trace.latency_ms ?? null;
    }
  } finally {
    Object.assign(state, { contactNumber, userText, overrides, timings, trace, session, snapshot, customer, cls, turnCtx, settings, t, routing, entry, allIntents, intentsByName, currentIntent, classifyModel, isEntryTurn, ragResult, flowMode, allowedIntents, resolvedMode, pendingDecision, forcedRow, classifyInput });
  }
}

/** The classification of a turn whose reply is fixed: the default intent, nothing to do. */
export function skippedClassification(row, reason) {
  return {
    intent: row?.name || DEFAULT_INTENT, intentRow: row || null, nextIntent: null, scope: row?.scope || 'general',
    confidence: 1, ambiguous: false, action: 'respond', reason: `skipped_classifier:${reason}`, notes: null,
    turnRelation: 'new', toolName: null, toolArgs: {}, slotsUpdate: {}, slotRejections: [], slotsRemove: [],
    slotSchema: [], missingSlots: [], requiresConfirmation: false, awaitingConfirmation: false,
    trace: { skipped: reason, raw_output: null },
  };
}
