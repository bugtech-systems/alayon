// Pipeline stage: plan. Moved verbatim from runAgentChat (Studio v2 phase 3).
import { recordProposal } from '../../learning/proposals.js';
import { draftInBackground } from '../../learning/propose.js';
import { config } from '../../config.js';
import { getTool } from '../../tools/index.js';
import { getIntentPrimaryToolName, getIntentToolSequence, missingIntentToolInputs } from '../intentConfig.js';
import { explicitOrderSlots, hydrateContactSlots, hasValue, slotsAnswered, declinedSlots, awaitedSlotAnswers } from '../sessionSlots.js';
import { missingRequiredSlots, mapIntentToolArguments, missingToolArguments, normalizeSlotSchema, validateSlotValue } from '../slotTools.js';
import { resolveModels } from '../models.js';
import { activeProcedure } from '../../memory/store.js';
import { isTypedProcedure, procedureTools, resolveStepArgs, walkProcedure } from '../procedureRun.js';
import { DEFAULT_INTENT, ORDER_WORDS, normalizeSlotNames, DEFAULT_SCOPE, restrictToolArguments, intentRequiresTool, uniqueMissingSlots, synthIntent } from './support.js';

/**
 * Plan the turn: merge slots, settle the intent (complete_into), build tool arguments,
 * find what is missing, and apply grounding and recovery rules. Resolves the final
 * intent's models.
 */
export async function plan(state) {
  let { sessionId, contactNumber, userText, overrides, L, trace, session, inbound, snapshot, customer, scope, cls, resolvedIntentRow, mergedSlots, settings, t, injection, offScope, intentsByName, currentIntent, models, classifyModel, composeModel, fallbackModel, ragResult, pendingDecision, slotsBefore, completeInto, intentToolName, configuredSequence, confidenceThreshold, hasGrounding, lowConfidence, strictThreshold, matchesStrictIntent, strictGrounded, answeredSlotAsk, strictFallback, finalIntentModels } = state;
  try {
    /* ── 11. Apply to session ── */
    resolvedIntentRow = cls.intentRow || currentIntent || synthIntent(DEFAULT_INTENT, scope);

    slotsBefore = { ...(session.slots || {}) };
    mergedSlots = {
      ...hydrateContactSlots(session.slots, session, contactNumber, customer),
      ...(cls.slotsUpdate || {}),
    };
    for (const k of cls.slotsRemove || []) delete mergedSlots[k];
    // A count or size the customer states outright beats any stored or model-extracted value
    // ("Order po ulit ako ng 3 galon" must not reuse quantity=2 from the last order).
    if (!pendingDecision) {
      const declared = new Set((Array.isArray(resolvedIntentRow?.slot_schema) ? resolvedIntentRow.slot_schema : [])
        .map((slot) => (typeof slot === 'string' ? slot : slot?.name)).filter(Boolean));
      const stated = explicitOrderSlots(userText);
      for (const [key, value] of Object.entries(stated)) {
        if (declared.has(key) && mergedSlots[key] !== value) {
          mergedSlots[key] = value;
          (trace.stages.explicit_slots ||= {})[key] = value;
        }
      }
    }
    // The slots the last reply asked for: a short answer ("3 po", "yung slim", "bukas") fills
    // them by type when the classifier left them empty, so the agent does not ask again.
    const asked = session.flow_state?.awaiting_slots;
    if (!pendingDecision && Array.isArray(asked) && asked.length
      && session.flow_state?.awaiting_intent === resolvedIntentRow?.name) {
      const defs = normalizeSlotSchema(resolvedIntentRow.slot_schema).filter((d) => asked.includes(d.name) && !hasValue(mergedSlots[d.name]));
      for (const [key, value] of Object.entries(awaitedSlotAnswers(userText, defs))) {
        const ok = validateSlotValue(defs.find((d) => d.name === key), value);
        if (!ok.ok) continue;
        mergedSlots[key] = ok.value;
        (trace.stages.awaited_slots ||= {})[key] = ok.value;
      }
    }
    // The classifier's "missing" list was made before the slots above were merged: a slot the
    // customer has now given ("3 slim po") is not missing, and asking for it again loops.
    if (Array.isArray(cls.missingSlots) && cls.missingSlots.length) {
      const before = cls.missingSlots.length;
      cls.missingSlots = cls.missingSlots.filter((slot) => !hasValue(mergedSlots[typeof slot === 'string' ? slot : slot?.name]));
      if (cls.action === 'ask' && before && !cls.missingSlots.length && !pendingDecision) {
        cls.action = 'proceed';
        cls.reason = 'missing_slots_filled_from_message';
      }
    }
    // A quote intent whose details are complete becomes the order when the customer is ordering
    // ("Gusto ko mag-order" … "3 slim po bukas"): metadata.complete_into names the write intent,
    // which shows the POS total and asks yes/no. A price question alone stays a quote.
    completeInto = resolvedIntentRow?.metadata?.complete_into;
    if (completeInto && !pendingDecision && cls.action === 'proceed' && !(cls.missingSlots || []).length) {
      const recentUser = (session.flow_state?.turn_context || []).filter((t) => t.role === 'user').slice(-2).map((t) => t.text);
      const target = intentsByName.get(completeInto);
      if (target && ORDER_WORDS.test([userText, ...recentUser].join(' '))) {
        trace.stages.completed_into = { from: resolvedIntentRow.name, to: target.name };
        resolvedIntentRow = target;
        cls.intent = target.name;
        cls.intentRow = target;
        cls.toolName = null;
        cls.toolArgs = {};
        const declared = new Set(normalizeSlotNames(target.slot_schema));
        for (const [key, value] of Object.entries(explicitOrderSlots(userText))) {
          if (declared.has(key)) mergedSlots[key] = value;
        }
        cls.missingSlots = missingRequiredSlots(target, mergedSlots);
        if (cls.missingSlots.length) cls.action = 'ask';
      }
    }

    // The loop record reports what the turn acted on, not the classifier's first guess.
    if (trace.stages.classification?.parsed) {
      trace.stages.classification.parsed.missing_slots = cls.missingSlots || [];
      trace.stages.classification.parsed.final_action = cls.action;
    }

    session.current_intent = resolvedIntentRow.name;
    session.current_scope  = resolvedIntentRow.scope || scope;
    session.slots          = mergedSlots;
    scope = session.current_scope;

    /* The intent contract is authoritative for tool selection. Build tool
     * arguments from validated session slots plus the model's explicit args. */
    intentToolName = getIntentPrimaryToolName(resolvedIntentRow);
    cls.classifierToolName = cls.toolName || null;
    if (intentToolName) cls.toolName = intentToolName;
    cls.toolArgs = restrictToolArguments(
      cls.toolName,
      mapIntentToolArguments(resolvedIntentRow, cls.toolArgs, mergedSlots, userText),
    );
    configuredSequence = getIntentToolSequence(resolvedIntentRow);
    if (configuredSequence.length) {
      const producedSlotNames = new Set(configuredSequence.flatMap((step) =>
        Object.keys(step.save_slots || step.output_slots || {})));
      const beforeFilter = cls.missingSlots || [];
      cls.missingSlots = beforeFilter.filter((slot) =>
        !producedSlotNames.has(typeof slot === 'string' ? slot : slot?.name));
      if (cls.action === 'ask' && beforeFilter.length && !cls.missingSlots.length) {
        cls.action = 'proceed';
        cls.reason = 'required_slots_available_from_tool_sequence';
      }
    }
    cls.missingToolArgs = configuredSequence.length
      ? missingIntentToolInputs(resolvedIntentRow, cls.toolArgs, mergedSlots, {
        customer: snapshot || customer,
        session,
        userText,
      })
      : cls.toolName
        ? missingToolArguments(resolvedIntentRow, getTool(cls.toolName), cls.toolArgs, mergedSlots)
        : [];
    if (cls.missingToolArgs.length && !['cancel', 'handoff'].includes(cls.action)) {
      cls.action = 'ask';
      cls.reason = 'missing_tool_arguments';
      cls.missingSlots = uniqueMissingSlots([...(cls.missingSlots || []), ...cls.missingToolArgs]);
    }
    // A typed procedure (Studio v2 §6.1) decides the order of questions and when to confirm.
    // Its tools join the intent's for this turn, so a write among them needs a yes.
    state.procedure = resolvedIntentRow?.name
      ? await activeProcedure(resolvedIntentRow.name).catch(() => null)
      : null;
    if (isTypedProcedure(state.procedure) && !['cancel', 'handoff'].includes(cls.action)) {
      const meta = resolvedIntentRow.metadata || {};
      const tools = procedureTools(state.procedure);
      resolvedIntentRow = { ...resolvedIntentRow, metadata: { ...meta, allowed_tools: [...new Set([...(meta.allowed_tools || []), ...tools])] } };
      cls.intentRow = resolvedIntentRow;
      const walk = walkProcedure(state.procedure, { slots: mergedSlots, customer: snapshot || customer || {}, confirmed: pendingDecision === 'proceed' });
      trace.stages.procedure_plan = { id: state.procedure.id, path: walk.path, stop: walk.stop };
      if (walk.stop.kind === 'ask' && !pendingDecision) {
        cls.action = 'ask';
        cls.reason = 'procedure_ask';
        cls.missingSlots = uniqueMissingSlots([walk.stop.slot, ...(cls.missingSlots || [])]);
      } else if (walk.stop.kind === 'confirm' || walk.stop.kind === 'tool') {
        // The procedure is ready to act: a confirm step ahead asks yes/no first.
        if (walk.stop.kind === 'confirm') { cls.requiresConfirmation = true; cls.procedureConfirm = true; }
        if (cls.action === 'ask' && !(cls.missingToolArgs || []).length) {
          cls.action = 'proceed';
          cls.reason = 'procedure_ready';
          cls.missingSlots = [];
        }
        // With no tool of its own, the intent's action is the procedure's write step (what a
        // confirmation quotes), else its first tool; arguments come from that step.
        if (!cls.toolName && tools.length) {
          const step = state.procedure.steps.find((s) => s.tool && getTool(s.tool)?.write)
            || state.procedure.steps.find((s) => s.tool);
          cls.toolName = step.tool;
          const args = resolveStepArgs(step.args_map, { slots: mergedSlots, customer: snapshot || customer || {} });
          for (const name of getTool(step.tool)?.requires || []) if (!hasValue(args[name]) && hasValue(mergedSlots[name])) args[name] = mergedSlots[name];
          cls.toolArgs = args;
        }
      }
    }
    if (intentRequiresTool(resolvedIntentRow) && !intentToolName && !isTypedProcedure(state.procedure)) {
      cls.action = 'handoff';
      cls.reason = 'intent_requires_tool_but_no_tool_is_bound';
    }

    confidenceThreshold = Number(
      settings?.confidence_threshold ?? 0.35,
    );
    hasGrounding = Boolean(
      ragResult.promoted.length || ragResult.knowledge.length,
    );
    lowConfidence = Number(cls.confidence || 0) < confidenceThreshold;
    strictThreshold = Math.max(confidenceThreshold, Number(resolvedIntentRow.confidence_threshold ?? 0));
    matchesStrictIntent = (hit) => hit.intent === resolvedIntentRow.name
      && Number(hit.vector_score ?? hit.similarity ?? hit.score ?? 0) >= Number(ragResult.metrics?.min_score ?? 0.5);
    strictGrounded = [...ragResult.promoted, ...ragResult.knowledge, ...ragResult.examples].some(matchesStrictIntent);
    // An answer to the slot question the agent just asked ("quantity: 2", "3 po") is grounded
    // by that question: it carries a value for a declared slot of the intent being filled, and
    // the strict flow already limits the intent to the current one or its continuations.
    answeredSlotAsk = session.awaiting === 'slot' && !pendingDecision
      && slotsAnswered(slotsBefore, mergedSlots, resolvedIntentRow).length > 0;
    trace.stages.classification.answered_slot_ask = answeredSlotAsk || undefined;
    strictFallback = overrides.strict_grounding === true && !pendingDecision && !answeredSlotAsk
      && (Number(cls.confidence || 0) < strictThreshold || !strictGrounded);
    if (strictFallback) {
      cls.action = 'handoff';
      cls.reason = 'strict_grounding_insufficient';
      trace.recovery = { kind: cls.reason, confidence: cls.confidence, threshold: strictThreshold };
    }
    if (!strictFallback && lowConfidence && !hasGrounding && !pendingDecision) {
      cls.action = 'handoff';
      cls.reason = cls.reason || 'low_confidence_without_grounding';
      trace.recovery = {
        ...(trace.recovery || {}),
        kind: 'low_confidence',
        confidence: cls.confidence,
        threshold: confidenceThreshold,
      };
      // The profile's "When unsure" (§9): hand off (the default), ask what they need, or
      // send the store's fallback text.
      const unsure = state.settings?.when_unsure || 'handoff';
      trace.recovery.when_unsure = unsure;
      if (unsure === 'ask' || unsure === 'fallback') {
        cls.action = 'respond';
        cls.reason = unsure === 'ask' ? 'low_confidence_ask' : 'low_confidence_fallback';
        cls.toolName = null;
        cls.toolArgs = {};
        if (unsure === 'ask') {
          cls.notes = 'Not sure what the customer needs: ask one short question about what they want. Do not guess, quote or offer anything.';
        } else {
          state.unsureReply = state.settings?.fallback_message || null;
        }
      }
      // Observe → Propose: keep the message as a draft intent proposal for review.
      if (overrides.observe_learning !== false && overrides.train_mode !== 'off_no_learning' && !injection && !offScope) {
        recordProposal({
          utterance: userText,
          sessionId: session?.id,
          messageId: inbound?.id,
          contactNumber: session?.contact_number,
          confidence: cls.confidence,
          candidates: [
            ...(cls.intent ? [{ intent: cls.intent, score: cls.confidence }] : []),
            ...((ragResult.nextIntentCandidates || []).slice(0, 4).map((c) => ({ intent: c.intent || c.name || c, score: c.score ?? null }))),
          ],
          source: overrides.train_mode === 'free' ? 'free_mode' : 'low_confidence',
        }).then((pid) => {
          trace.recovery.proposal_id = pid;
          // Training Mode drafts the proposal (intent, procedure, template) after the reply (§5).
          if (pid && ['guided', 'free'].includes(overrides.train_mode)) {
            trace.recovery.proposal_drafting = true;
            draftInBackground(pid);
          }
        })
          .catch((e) => L.warn?.('learning.proposal_failed', { error: e?.message }));
      }
    }
    if (injection || offScope || state.bareAnswer || state.closing) {
      cls.action = 'respond';
      cls.toolName = null;
      cls.toolArgs = {};
      cls.missingSlots = [];
      cls.reason = injection ? 'prompt_injection_deflection' : offScope ? 'off_scope_deflection'
        : state.closing ? 'customer_closing' : 'bare_answer_nothing_pending';
    }
    // Closing mid-question: the details of the request they walked away from are dropped, so
    // the next conversation starts clean. Who the customer is stays.
    if (state.closing && state.trace.closing?.awaiting_before) {
      const left = intentsByName.get(state.turnBefore?.current_intent) || null;
      for (const k of declinedSlots(left, {})) delete mergedSlots[k];
      session.slots = mergedSlots;
      state.trace.closing.dropped = declinedSlots(left, {});
    }
    if ((injection || offScope || state.bareAnswer || lowConfidence || strictFallback) && !pendingDecision) {
      const recoveryIntent = intentsByName.get('fallback')
        || intentsByName.get(DEFAULT_INTENT)
        || resolvedIntentRow;
      if (recoveryIntent) {
        resolvedIntentRow = recoveryIntent;
        cls.intent = recoveryIntent.name;
        cls.intentRow = recoveryIntent;
        session.current_intent = recoveryIntent.name;
        session.current_scope = recoveryIntent.scope || DEFAULT_SCOPE;
        scope = session.current_scope;
      }
    }

    // Classification can switch to a different intent. Resolve that intent's
    // compose/agent model now so its model row and prompt take effect this turn.
    finalIntentModels = await resolveModels({ intent: resolvedIntentRow, overrides, settings, config });
    composeModel = finalIntentModels.compose;
    fallbackModel = finalIntentModels.fallback;
    models = { ...finalIntentModels, classify: classifyModel };
    trace.stages.models = {
      classify: cls.trace?.model || classifyModel?.model_name || classifyModel?.name || settings.classifyModel || null,
      classify_alias: classifyModel?.name || null,
      extract: models.extract?.model_name || models.extract?.name || null,
      agent: models.agent?.model_name || models.agent?.name || null,
      compose: composeModel?.model_name || composeModel?.name || settings.composeModel || null,
      compose_alias: composeModel?.name || null,
      fallback: fallbackModel?.model_name || fallbackModel?.name || settings.fallbackModel || null,
    };

    if (trace.stages.classification?.parsed) {
      trace.stages.classification.parsed.action = cls.action;
      trace.stages.classification.parsed.reason = cls.reason;
      trace.stages.classification.parsed.confidence = cls.confidence;
    }
  } finally {
    Object.assign(state, { sessionId, contactNumber, userText, overrides, L, trace, session, inbound, snapshot, customer, scope, cls, resolvedIntentRow, mergedSlots, settings, t, injection, offScope, intentsByName, currentIntent, models, classifyModel, composeModel, fallbackModel, ragResult, pendingDecision, slotsBefore, completeInto, intentToolName, configuredSequence, confidenceThreshold, hasGrounding, lowConfidence, strictThreshold, matchesStrictIntent, strictGrounded, answeredSlotAsk, strictFallback, finalIntentModels });
  }
}
