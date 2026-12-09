// src/workflow/langchainAgent.js
'use strict';

import { buildLoopRecord, sessionDialect } from './loopRecord.js';
import { q, nowMs, currentTenant } from '../db.js';
import { cached } from '../runtime/cache.js';
import { recordProposal } from '../learning/proposals.js';
import { LEARNING_TOOLS } from '../tools/learning.js';
import { id } from '../utils/ids.js';
import { sanitizePhoneNumber } from '../utils/helpers.js';
import { config } from '../config.js';
import { log } from './logger.js';
import { getOrCreateSession, updateSession, pushReply } from './session.js';
import { retrieveContext } from './retrieve.js';
import { classifyTurn } from './classify.js';
import { buildCandidates } from './candidates.js';
import { composeTurn } from './compose.js';
import { resolveCustomer } from './customerState.js';
import { resolveActiveScope, resolveEntryIntent, SCOPES } from './scopeRouter.js';
import { detectInjection, detectOffScope } from '../ai/guards/guardrails.js';
import { isDuplicate } from './repeatGuard.js';
import { toolsCatalog, getTool, runTool } from '../tools/index.js';
import { runAgentTurn } from './agentRunner.js';
import {
  getIntentPrimaryToolName,
  getIntentToolNames,
  getIntentToolSequence,
  missingIntentToolInputs,
  runIntentToolSequence,
} from './intentConfig.js';
import { explicitOrderSlots, hydrateContactSlots, hasValue } from './sessionSlots.js';
import { missingRequiredSlots } from './slotTools.js';
import { activeProcedure } from '../memory/store.js';
import { resolveTurnFlowMode, computeAllowedIntents } from './flowRouter.js';
import { resolveModels } from './models.js';
import { normalizeRuntimeSettings } from './runtimeSettings.js';
import {
  mapIntentToolArguments,
  missingToolArguments,
  summarizeToolArguments,
} from './slotTools.js';

const DEFAULT_INTENT = 'help_menu';
/** Words that mean the customer is ordering, not just asking a price. */
const ORDER_WORDS = /\b(order|mag-?order|pa-?order|o-?order|pa-?deliver|deliver|ideliver|i-?deliver|padala|pahatid|bili|bibili|kuha|kukuha|pa-?refill|magpa-?refill)\b/i;
const normalizeSlotNames = (schema) => (Array.isArray(schema) ? schema : [])
  .map((slot) => (typeof slot === 'string' ? slot : slot?.name)).filter(Boolean);
const DEFAULT_SCOPE  = SCOPES?.general || 'general';
const LEGACY_INTENT_ALIASES = Object.freeze({
  alayon_help: 'help_menu',
  alayon_fallback: 'fallback',
  water_order_start: 'order_place',
  account_summary: 'account_check',
  subscription_start: 'subscribe_optin',
});
const LEGACY_TOOL_ALIASES = Object.freeze({
  check_existing_subscriber: 'subscription.status',
  find_subscriber_by_phone: 'subscription.status',
  create_subscriber: 'subscription.create',
  record_optout: 'subscription.stop',
  create_order: 'water.order.create',
  get_order: 'water.order.status',
  cancel_order: 'water.order.cancel',
  get_account_details: 'account.summary',
  get_account_balance: 'account.outstanding',
  get_referral_code: 'referral.list',
  handoff_to_human: 'handoff.human',
});

/* ───────────────────────────────────────────────────────────── */
export async function runAgentChat({
  sessionId, contactNumber, conversationId, customerId,
  userText, requestedScope = null, overrides = {}, returnTrace = true, channel = null,
}) {
  if (!String(userText || '').trim()) {
    return { ok: false, error: 'userText is required', reply: 'Please send a message.' };
  }
  const t0 = Date.now();
  const timings = {};
  const traceId = id('trc_agent');
  const L = makeLogger(traceId, { sessionId, conversationId });

  const trace = {
    trace_id: traceId, started_at: t0, mode: 'langchain_agent',
    channel: channel || overrides.channel || null,
    overrides, stages: {},
  };

  let session = null, inbound = null, snapshot = null, customer = null;
  let scope = DEFAULT_SCOPE, cls = null, resolvedIntentRow = null;
  let mergedSlots = {}, intentTable = [];
  let turnBefore = null;

  try {
    const settings = await loadSettings();
    trace.settings = {
      default_model: settings.defaultModel,
      classify_model: settings.classifyModel,
      compose_model: settings.composeModel,
      fallback_model: settings.fallbackModel,
      embed_model: settings.embedModel,
      temperature: settings.temperature,
      confidence_threshold: settings.confidenceThreshold,
      ambiguity_gap: settings.ambiguityGap,
      rag_neighbors: settings.ragNeighbors,
      rag_examples: settings.ragExamples,
      rag_min_score: settings.ragMinScore,
      max_response_length: settings.maxResponseLength,
    };

    /* ── 1. Session + hydrate ── */
    session = await getOrCreateSession({ sessionId, contactNumber, conversationId, customerId });
    session.current_intent = LEGACY_INTENT_ALIASES[session.current_intent] || session.current_intent;
    session.prev_intent = LEGACY_INTENT_ALIASES[session.prev_intent] || session.prev_intent;
    session.next_intent = LEGACY_INTENT_ALIASES[session.next_intent] || session.next_intent;
    session.slots = hydrateContactSlots(session.slots, session, contactNumber, null);

    /* ── 2. Customer ── */
    let t = Date.now();
    const resolved = await resolveCustomer({
      customerId: customerId || session.customer_id,
      contactNumber: sanitizePhoneNumber(contactNumber || session.contact_number),
    });
    customer = resolved.customer;
    snapshot = resolved.snapshot;
    timings.customer = Date.now() - t;
    session.slots = hydrateContactSlots(session.slots, session, contactNumber, customer);
    turnBefore = captureSessionState(session);
    if (!session.awaiting && turnBefore.next_intent) {
      session.prev_intent = turnBefore.current_intent || session.prev_intent || null;
      session.current_intent = turnBefore.next_intent;
      session.current_scope = turnBefore.next_scope || session.current_scope;
      trace.stages.next_intent = {
        predicted: { intent: turnBefore.next_intent, scope: turnBefore.next_scope },
        promoted_for_turn: true,
      };
    } else {
      trace.stages.next_intent = {
        predicted: { intent: turnBefore.next_intent, scope: turnBefore.next_scope },
        promoted_for_turn: false,
        reason: session.awaiting ? 'pending_interaction' : 'no_prediction',
      };
    }
    trace.stages.customer = { latency_ms: timings.customer, customer_id: customer?.id || null };

    /* ── 3. Scope + entry intent ── */
    const routing = resolveActiveScope({
      customer,
      sessionScope: session.current_scope,
      currentIntent: session.current_intent,
      requestedScope: overrides.scope || requestedScope,
    });
    scope = routing?.scope || session.current_scope || DEFAULT_SCOPE;
    trace.stages.scope = {
      requested: overrides.scope || requestedScope || null,
      resolved: scope,
      reason: routing?.reason || 'default',
      previous: turnBefore.current_scope,
    };

    const entry = resolveEntryIntent({ customer, session, scope }) || {
      intent: DEFAULT_INTENT, reason: 'default_entry',
    };

    /* ── 4. Persist inbound ── */
    inbound = await insertMessage({
      sessionId: session.id, conversationId: session.conversation_id,
      contactNumber: session.contact_number,
      customerId: customer?.id || session.customer_id || customerId || null,
      direction: 'in', message: userText,
      meta: { trace_id: traceId, mode: 'langchain' },
    });
    session._current_inbound_id = inbound?.id || null;

    /* ── 5. Guardrails ── */
    const injection = detectInjection(userText);
    const offScope = detectOffScope(userText);
    if (injection || offScope) {
      trace.recovery = { kind: injection ? 'injection' : 'off_scope' };
    }

    /* ── 6. Intents ── */
    const allIntents = await loadIntents();
    intentTable = allIntents;
    const intentsByName = new Map(allIntents.map((i) => [i?.name, i]));

    const pinnedIntent = intentsByName.get(session.current_intent);
    if (pinnedIntent) {
      session.current_intent = pinnedIntent.name;
      session.current_scope  = pinnedIntent.scope || scope;
      scope = session.current_scope;
    }

    const currentIntent =
      pinnedIntent
      || (session.current_intent && intentsByName.get(session.current_intent))
      || (entry?.intent && intentsByName.get(entry.intent))
      || null;

    if (currentIntent) {
      session.current_intent = currentIntent.name;
      session.current_scope  = currentIntent.scope || scope;
      scope = session.current_scope;
    }

    /* ── 7. Models (classify / compose / fallback) ── */
    let models = await resolveModels({ intent: currentIntent, overrides, settings, config });
    let classifyModel = models.classify;
    let composeModel = models.compose;
    let fallbackModel = models.fallback;
    trace.stages.models = {
      classify: classifyModel?.model_name || classifyModel?.name || settings.classifyModel || null,
      classify_alias: classifyModel?.name || null,
      compose:  composeModel?.model_name || composeModel?.name || settings.composeModel || null,
      compose_alias: composeModel?.name || null,
      fallback: fallbackModel?.model_name || fallbackModel?.name || settings.fallbackModel || null,
    };

    // A greeting/menu/fallback turn is still an entry point. Keep an active
    // order or account flow scoped, but let the next user message choose a
    // real domain after the menu or a generic fallback response.
    // An answered open (lookup) intent with nothing pending is also an entry point:
    // only a pending slot question or confirmation keeps the customer in its domain.
    // A guided/strict flow only binds while it is waiting for something (a slot answer or
    // a yes/no). Once its action is done ("Order RF-… cancelled") the customer may start
    // anything — e.g. a new order right after a cancel must not be routed to cancel again.
    const nothingPending = !session.awaiting && !session.pending_action;
    const isEntryTurn = !turnBefore.current_intent
      || ['help_menu', 'fallback'].includes(session.current_intent)
      || nothingPending;

    /* ── 8. Retrieval (3 kinds) ── */
    t = Date.now();
    const ragResult = await retrieveContext({
      userText, scope,
      prevIntent: session.prev_intent || null,
      currentIntent: session.current_intent || null,
      slots: session.slots,
      entry: isEntryTurn,
      settings, customer,
    });
    timings.retrieve = Date.now() - t;

    trace.stages.retrieval = {
      latency_ms: timings.retrieve,
      promoted_count:  ragResult.promoted.length,
      knowledge_count: ragResult.knowledge.length,
      example_count:   ragResult.examples.length,
      next_intent_candidates: ragResult.nextIntentCandidates.slice(0, 5),
      prefix: ragResult.prefix,
      query: ragResult.query,
      embed: ragResult.embed,
      results: {
        promoted: ragResult.promoted,
        knowledge: ragResult.knowledge,
        examples: ragResult.examples,
      },
      metrics: ragResult.metrics,
    };

    /* ── 9. Flow mode + allowed intents ── */
    const flowMode = resolveTurnFlowMode({ currentIntent, nothingPending, strictGrounding: overrides.strict_grounding });
    const ragIntentHints = uniqueNames([
      ...ragResult.promoted, ...ragResult.knowledge,
    ]);
    const { allowed: allowedIntents, mode: resolvedMode, expandedFrom } =
      computeAllowedIntents({
        currentIntent, flowMode, scope, allIntents,
        isEntry: isEntryTurn,
        ragIntentHints, fallbackIntentName: DEFAULT_INTENT,
      });

    trace.stages.flow = {
      mode: resolvedMode,
      expanded_from: expandedFrom,
      allowed: allowedIntents.map((i) => i.name),
      rag_intent_hints: ragIntentHints,
    };

    const pendingDecision = resolveConfirmationDecision(
      userText,
      session.awaiting === 'confirmation' ? session.pending_action : null,
      currentIntent,
    );
    if (pendingDecision) {
      trace.stages.pending = {
        awaiting: session.awaiting,
        action: pendingDecision,
        pending_action: normalizePendingAction(session.pending_action),
      };
    }

    /* ── 10. Classify ── */
    t = Date.now();
    // Known contact facts (the texting number) count as filled slots before the
    // classifier decides what is missing, so it never asks for them.
    session.slots = hydrateContactSlots(session.slots, session, contactNumber, customer);
    // A trainer re-running the turn with a chosen intent (Playground "Use this intent"):
    // the classifier only sees that intent, so it still extracts its slots.
    const forcedRow = !pendingDecision && overrides.force_intent ? intentsByName.get(String(overrides.force_intent)) : null;
    const classifyInput = {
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
    };
    cls = await classifyTurn(classifyInput);

    // Confirmation is a state-machine decision, not a semantic guess. The
    // classifier may still provide slots, but it cannot turn a clear "no"
    // into a write operation or make a clear "yes" wait for another prompt.
    if (pendingDecision === 'cancel') {
      cls.action = 'respond';
      cls.requiresConfirmation = false;
      cls.toolName = null;
      cls.toolArgs = {};
      cls.reason = 'customer_cancelled_pending_action';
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

    /* ── 11. Apply to session ── */
    resolvedIntentRow = cls.intentRow || currentIntent || synthIntent(DEFAULT_INTENT, scope);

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
    const completeInto = resolvedIntentRow?.metadata?.complete_into;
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
    const intentToolName = getIntentPrimaryToolName(resolvedIntentRow);
    cls.classifierToolName = cls.toolName || null;
    if (intentToolName) cls.toolName = intentToolName;
    cls.toolArgs = restrictToolArguments(
      cls.toolName,
      mapIntentToolArguments(resolvedIntentRow, cls.toolArgs, mergedSlots, userText),
    );
    const configuredSequence = getIntentToolSequence(resolvedIntentRow);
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
    if (intentRequiresTool(resolvedIntentRow) && !intentToolName) {
      cls.action = 'handoff';
      cls.reason = 'intent_requires_tool_but_no_tool_is_bound';
    }

    const confidenceThreshold = Number(
      settings?.confidence_threshold ?? 0.35,
    );
    const hasGrounding = Boolean(
      ragResult.promoted.length || ragResult.knowledge.length,
    );
    const lowConfidence = Number(cls.confidence || 0) < confidenceThreshold;
    const strictThreshold = Math.max(confidenceThreshold, Number(resolvedIntentRow.confidence_threshold ?? 0));
    const matchesStrictIntent = (hit) => hit.intent === resolvedIntentRow.name
      && Number(hit.vector_score ?? hit.similarity ?? hit.score ?? 0) >= Number(ragResult.metrics?.min_score ?? 0.5);
    const strictGrounded = [...ragResult.promoted, ...ragResult.knowledge, ...ragResult.examples].some(matchesStrictIntent);
    const strictFallback = overrides.strict_grounding === true && !pendingDecision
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
        }).then((pid) => { trace.recovery.proposal_id = pid; })
          .catch((e) => L.warn?.('learning.proposal_failed', { error: e?.message }));
      }
    }
    if (injection || offScope) {
      cls.action = 'respond';
      cls.toolName = null;
      cls.toolArgs = {};
      cls.reason = injection ? 'prompt_injection_deflection' : 'off_scope_deflection';
    }
    if ((injection || offScope || lowConfidence || strictFallback) && !pendingDecision) {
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
    const finalIntentModels = await resolveModels({ intent: resolvedIntentRow, overrides, settings, config });
    composeModel = finalIntentModels.compose;
    fallbackModel = finalIntentModels.fallback;
    models = { ...finalIntentModels, classify: classifyModel };
    trace.stages.models = {
      classify: cls.trace?.model || classifyModel?.model_name || classifyModel?.name || settings.classifyModel || null,
      classify_alias: classifyModel?.name || null,
      compose: composeModel?.model_name || composeModel?.name || settings.composeModel || null,
      compose_alias: composeModel?.name || null,
      fallback: fallbackModel?.model_name || fallbackModel?.name || settings.fallbackModel || null,
    };

    if (trace.stages.classification?.parsed) {
      trace.stages.classification.parsed.action = cls.action;
      trace.stages.classification.parsed.reason = cls.reason;
      trace.stages.classification.parsed.confidence = cls.confidence;
    }

    /* ── 12. Confirmation gate ── */
    const candidateIntentTools = resolveIntentTools({ resolvedIntentRow, skipTools: false });
    const confirmationApproved = pendingDecision === 'proceed';
    const writeTool = candidateIntentTools.some((tool) => tool.write);
    const needsConfirmation = isConfirmationRequired(resolvedIntentRow, cls) || writeTool;
    const awaitingConfirmation = needsConfirmation
      && !confirmationApproved
      && pendingDecision !== 'cancel'
      && !['ask', 'handoff'].includes(cls.action);

    /* ── 13. Strict tool scoping ── */
    let effectiveAction = injection || offScope || pendingDecision === 'cancel'
      ? 'respond'
      : awaitingConfirmation
        ? 'confirm'
        : (cls.action || 'respond');
    const toolsForPrompt = resolveIntentTools({
      resolvedIntentRow,
      skipTools: overrides.skip_tools
        || injection
        || offScope
        || pendingDecision === 'cancel'
        || ['ask', 'confirm', 'handoff'].includes(effectiveAction),
    });
    const allowedToolNames = new Set(toolsForPrompt.map((t) => t.name));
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

    /* ── 14. Tool agent run (never the final reply) ── */
    // The intent is settled: its active procedure (Memory → Procedures) guides the agent
    // and compose. A missing table or a read error only means no procedure this turn.
    const procedure = resolvedIntentRow?.name
      ? await activeProcedure(resolvedIntentRow.name).catch(() => null)
      : null;
    trace.stages.procedure = procedure ? { id: procedure.id, intent: procedure.intent, version: procedure.version, steps: procedure.steps.length } : null;
    let agentResult = { reply: '', toolRuns: [], iterations: 0, trace: null };
    t = Date.now();
    const toolReady = allowedToolNames.size > 0 && !(cls.missingToolArgs || []).length;
    const configuredToolSequence = getIntentToolSequence(resolvedIntentRow);
    if (toolReady
      && !injection
      && !offScope
      && pendingDecision !== 'cancel'
      && !['ask', 'confirm', 'handoff'].includes(effectiveAction)) {
      if (configuredToolSequence.length) {
        const sequenceResult = await runIntentToolSequence({
          intent: resolvedIntentRow,
          session,
          slots: mergedSlots,
          initialArgs: cls.toolArgs,
          userText,
          customer,
          customerSnapshot: snapshot,
          contactNumber: session.contact_number,
          writesApproved: confirmationApproved,
        });
        agentResult = {
          reply: '',
          toolRuns: sequenceResult.toolRuns,
          iterations: sequenceResult.toolRuns.length,
          slots: sequenceResult.slots,
          slotUpdates: sequenceResult.slotUpdates,
          trace: {
            model: 'configured_tool_sequence',
            tool_calls: sequenceResult.toolRuns.map((run) => ({ tool: run.tool, ok: run.ok })),
            iterations: sequenceResult.toolRuns.length,
            stopped: sequenceResult.stopped,
            configured_steps: sequenceResult.configured_steps,
          },
        };
        mergedSlots = { ...mergedSlots, ...sequenceResult.slotUpdates };
        session.slots = mergedSlots;
      }

      // A confirmed pending action is a decision already made: run exactly the tool and
      // arguments the customer said yes to, never ask the LLM tool loop to decide again
      // (with a quote tool also bound it would often just re-describe the order).
      const confirmedPendingCall = confirmationApproved
        && cls.toolName
        && allowedToolNames.has(cls.toolName);
      const directCall = !configuredToolSequence.length
        && !overrides.force_agent
        && cls.toolName
        && (confirmedPendingCall || (cls.toolName === getIntentPrimaryToolName(resolvedIntentRow)
        // Free mode adds the learn.* drafting tools; they must not stop the intent's
        // own tool from running directly (it would fall to the LLM tool loop instead).
        && [...allowedToolNames].filter((name) => !LEARNING_TOOLS.includes(name)).length === 1));
      if (!configuredToolSequence.length && directCall) {
        const toolStarted = Date.now();
        const result = await runTool(cls.toolName, {
          args: cls.toolArgs,
          session,
          sessionId: session.id,
          text: userText,
        }, { session, contactNumber: session.contact_number });
        agentResult = {
          reply: '',
          toolRuns: [{
            tool: cls.toolName,
            call: { name: cls.toolName, args: cls.toolArgs },
            ok: result?.ok !== false,
            result,
            data: result?.data || null,
            error: result?.ok === false ? result?.message || 'tool_failed' : null,
            depth: 1,
            ms: Date.now() - toolStarted,
            write: Boolean(getTool(cls.toolName)?.write),
          }],
          iterations: 1,
          trace: {
            model: 'direct_tool_call',
            tool_calls: [{ tool: cls.toolName, ok: result?.ok !== false }],
            iterations: 1,
          },
        };
      } else if (!configuredToolSequence.length) {
        agentResult = await runAgentTurn({
          session, userText,
          // The intent's active procedure rides on the intent: the agent's system message shows its steps.
          intent: procedure ? { ...resolvedIntentRow, procedure } : resolvedIntentRow,
          customerSnapshot: snapshot,
          // Facts only: phrasings are what customers say, not knowledge.
          ragHints: (ragResult.knowledge || []).slice(0, 8),
          allowedToolNames,
          initialToolCall: cls.toolName ? { name: cls.toolName, args: cls.toolArgs } : null,
          model: composeModel?.model_name || composeModel?.name || settings.composeModel,
          temperature: overrides.temperature ?? composeModel?.temperature
            ?? composeModel?.metadata?.default_params?.temperature ?? settings.temperature,
          maxIterations: Number(overrides.max_iterations || 5),
          // Defense in depth: the gate above only lets writes through once confirmed.
          writesApproved: confirmationApproved || !needsConfirmation,
          returnTrace,
          modelRow: composeModel,
        });
      }
    } else if (effectiveAction === 'confirm' && !injection && !offScope) {
      // Before asking "shall I place it?", show what the POS would charge: run the write
      // tool's read-only preview (e.g. water.order.quote) so the question carries real totals.
      const previewName = getTool(cls.toolName || getIntentPrimaryToolName(resolvedIntentRow))?.preview;
      if (previewName && getTool(previewName) && !getTool(previewName).write) {
        const previewStarted = Date.now();
        const result = await runTool(previewName, {
          args: cls.toolArgs,
          session,
          sessionId: session.id,
          text: userText,
        }, { session, contactNumber: session.contact_number });
        // The customer says yes to what was quoted: pin the product the preview resolved,
        // so the write places that exact product and not whatever "oo, tuloy po" matches.
        if (result?.ok !== false && result?.data?.product_id && !cls.toolArgs?.product_id) {
          cls.toolArgs = { ...(cls.toolArgs || {}), product_id: result.data.product_id };
        }
        agentResult = {
          reply: '',
          toolRuns: [{
            tool: previewName,
            call: { name: previewName, args: cls.toolArgs },
            ok: result?.ok !== false,
            result,
            data: result?.data || null,
            error: result?.ok === false ? result?.message || 'tool_failed' : null,
            depth: 1,
            preview: true,
            ms: Date.now() - previewStarted,
          }],
          iterations: 1,
          trace: { model: 'confirmation_preview', tool_calls: [{ tool: previewName, ok: result?.ok !== false }], iterations: 1 },
        };
        // Nothing to confirm (no cancellable order, product sold out…): say why instead of
        // asking a yes/no the write would refuse anyway.
        if (result?.ok === false) {
          effectiveAction = 'respond';
          trace.stages.tools.action = 'respond';
          trace.stages.confirmation.awaiting = false;
          trace.stages.confirmation.preview_refused = result?.message || true;
        }
      }
    }
    timings.agent = Date.now() - t;

    trace.stages.agent = {
      latency_ms: timings.agent,
      iterations: agentResult.iterations,
      model: agentResult.trace?.model || composeModel?.model_name || composeModel?.name || null,
      tool_calls: agentResult.trace?.tool_calls || [],
      tool_runs: agentResult.toolRuns || [],
    };

    /* ── 15. Compose is always the final user-visible stage ── */
    const toolRuns = agentResult.toolRuns || [];
    const lastRun = pickMeaningfulRun(toolRuns);
    t = Date.now();
    const composed = strictFallback && !injection && !offScope ? {
      reply: 'Could you clarify what you need help with and share any relevant details?',
      stage: 'fallback',
      awaiting: null,
      trace: { strict_grounding: false },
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
      knowledge: overrides.strict_grounding === true ? ragResult.knowledge.filter(matchesStrictIntent) : ragResult.knowledge,
      examples: ragResult.examples,
      rag: ragResult.knowledge,
      recentReplies: session.recent_replies || [],
      turnContext: buildTurnContext(session),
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
        strictGrounding: overrides.strict_grounding === true,
      },
      recovery: trace.recovery,
      allToolRuns: toolRuns,
      fallbackModelRow: fallbackModel,
      procedure,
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

    /* ── 16. Persist ── */
    const analysis = buildAgentAnalysis({
      intent: resolvedIntentRow, scope, cls, agentResult,
      ragResult, flowMode: resolvedMode, models, timings, t0,
      composed, turnBefore,
    });

    const stage = composed.stage || (
      effectiveAction === 'ask' ? 'ask'
      : effectiveAction === 'confirm' ? 'confirm'
      : effectiveAction === 'handoff' ? 'handoff'
      : agentResult.iterations > 0 ? 'proceed'
      : 'respond'
    );
    const pendingAction = composed.awaiting === 'confirmation'
      ? {
          intent: resolvedIntentRow.name,
          tool: resolvedIntentRow.tool_name || null,
          args: cls.toolArgs || {},
          slots: mergedSlots,
          summary: resolvedIntentRow.description || resolvedIntentRow.name,
        }
      : null;

    const finalAwaiting = composed.awaiting || null;
    // A write that went through ends that request: its per-order slots (quantity, size,
    // schedule…) must not carry into the customer's next order. Who they are and where
    // they live stays.
    const wroteOk = (agentResult.toolRuns || []).some((run) => run.ok && getTool(run.tool)?.write);
    if (wroteOk) mergedSlots = dropRequestSlots(mergedSlots, resolvedIntentRow);
    return await persistAndReturn({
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
      ragResult, classification: cls, composed,
    });
  } catch (err) {
    return await handleFatal({ err, session, scope, inbound, traceId, timings, t0, trace, returnTrace, L, turnBefore });
  }
}

/* ───────────────────────────────────────────────────────────── */
/*  Helpers (largely unchanged from your current file)          */
/* ───────────────────────────────────────────────────────────── */

const KEEP_AFTER_WRITE = new Set([
  'phone', 'contact_number', 'customer_id', 'first_name', 'last_name', 'name',
  'is_subscribed', 'address', 'barangay', 'municipality', 'landmark',
]);

function dropRequestSlots(slots = {}, intentRow) {
  const declared = (Array.isArray(intentRow?.slot_schema) ? intentRow.slot_schema : [])
    .map((slot) => (typeof slot === 'string' ? slot : slot?.name))
    .filter(Boolean);
  const out = { ...slots };
  for (const key of declared) if (!KEEP_AFTER_WRITE.has(key)) delete out[key];
  return out;
}

function uniqueNames(rows = []) {
  const seen = new Set();
  for (const r of rows) if (r?.intent && !seen.has(r.intent)) seen.add(r.intent);
  return [...seen];
}

function hasClassifierOverride(overrides = {}) {
  return Boolean(overrides.classify_model || overrides.classifyModel);
}

function hasIntentClassifier(intent) {
  const metadata = intent?.metadata || {};
  return Boolean(
    intent?.classify_model || intent?.classify_model_name || intent?.model_name
    || metadata.classify_model_name || metadata.classify_model
    || intent?.system_prompt || intent?.response_template
    || metadata.system_prompt || metadata.response_template,
  );
}

function modelIdentity(model) {
  return model?.model_name || model?.name || null;
}

function restrictToolArguments(toolName, args = {}) {
  if (!toolName) return {};
  const properties = getTool(toolName)?.parameters?.properties || {};
  return Object.fromEntries(Object.entries(args).filter(([name]) =>
    Object.prototype.hasOwnProperty.call(properties, name)));
}

function isConfirmationRequired(intentRow, cls) {
  const meta = intentRow?.metadata || {};
  return cls?.requiresConfirmation === true
      || intentRow?.confirmation_required === true
      || meta.confirmation_required === true
      || intentRow?.needs_confirmation === true
      || meta.needs_confirmation === true;
}

function intentRequiresTool(intentRow) {
  const meta = intentRow?.metadata || {};
  return intentRow?.requires_tool === true || meta.requires_tool === true
    || getIntentPrimaryToolName(intentRow) != null;
}

function buildConfirmationSummary({ intent, toolName, args, required }) {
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

function uniqueMissingSlots(items = []) {
  const seen = new Set();
  return items.filter((item) => {
    const name = typeof item === 'string' ? item : item?.name;
    if (!name || seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

function isTerminalIntent(intentRow) {
  const meta = intentRow?.metadata || {};
  return intentRow?.is_terminal === true
    || intentRow?.terminal === true
    || meta.is_terminal === true
    || meta.terminal === true;
}

function resolveIntentTools({ resolvedIntentRow, skipTools }) {
  if (skipTools) return [];
  const allowed = new Set(getIntentToolNames(resolvedIntentRow));
  return toolsCatalog().filter((tool) => allowed.has(tool.name));
}

function synthIntent(name, scope) {
  return {
    name: name || DEFAULT_INTENT, scope: scope || DEFAULT_SCOPE,
    slot_schema: [], tool_name: null, next_intents: [],
    flow_mode: 'open', needs_confirmation: false, is_terminal: false, metadata: {},
  };
}

function resolveNextIntentForTerminal({ intentRow, currentScope, allIntents, allowedIntentNames = null }) {
  if (!intentRow) return null;
  const byName = new Map(allIntents.map((i) => [i?.name, i]));
  const candidates = [];
  for (const raw of parseNextIntentList(intentRow.next_intents)) {
    const name = typeof raw === 'string' ? raw : raw?.name;
    if (!name) continue;
    if (allowedIntentNames && !allowedIntentNames.has(name)) continue;
    const row = byName.get(name);
    if (!row || row.is_active === false || row.deleted_at) continue;
    candidates.push(row);
  }
  return candidates
    .sort((a, b) => Number(b.priority || 0) - Number(a.priority || 0))
    .at(0) || null;
}

function resolvePredictedNextIntent({
  completedIntentRow, completedIntentName, completedScope, intentTable = [],
  allowedIntentNames = null, classification, ragResult, awaiting, isTerminal,
}) {
  const byName = new Map(intentTable.map((row) => [row?.name, row]));
  const current = completedIntentRow || { name: completedIntentName, scope: completedScope };
  const isAllowed = (name) => !allowedIntentNames || allowedIntentNames.has(name);
  const activeRow = (name) => {
    if (!name || !isAllowed(name)) return null;
    const row = byName.get(name);
    return row && row.is_active !== false && !row.deleted_at ? row : null;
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
      row?.name === DEFAULT_INTENT && row.is_active !== false && !row.deleted_at,
    );
    return {
      row: fallback || { name: DEFAULT_INTENT, scope: completedScope },
      source: 'terminal_fallback',
    };
  }

  return { row: current, source: classified ? 'classifier_continuation' : 'current_intent' };
}

function parseNextIntentList(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }
  return [];
}

function pickMeaningfulRun(runs = []) {
  if (!runs.length) return null;
  for (let i = runs.length - 1; i >= 0; i--) if (runs[i]?.ok === false) return normalizeRun(runs[i]);
  for (let i = runs.length - 1; i >= 0; i--) if (runs[i]?.ok === true && runs[i]?.data) return normalizeRun(runs[i]);
  return normalizeRun(runs[runs.length - 1]);
}

function normalizeRun(run) {
  if (!run) return null;
  const result = run.result || run.data || { ok: run.ok, message: run.message || run.error || null, data: run.data || null };
  return {
    tool: run.tool || run.name || null, ok: run.ok !== false,
    call: run.call || run.toolCall || { name: run.tool, args: run.args || {} },
    result, error: run.error || null,
  };
}

function buildToolContext(runs = []) {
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

function buildAgentAnalysis({ intent, scope, cls, agentResult, ragResult, flowMode, models, timings, t0, composed, turnBefore }) {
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
      tool_sequence: getIntentToolSequence(intent),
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
async function persistAndReturn({
  traceId, session, inbound, timings, t0, trace,
  intentName, scope, reply, stage, awaiting, confidence, slots,
  pendingAction, toolRuns, analysis, customerSnapshot, intentTable,
  customerId, isTerminal, returnTrace, turnBefore, ragResult, classification, composed,
  allowedIntentNames,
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
  const finalSlots = hydrateContactSlots(slots || session.slots || {}, session, session.contact_number, null);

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
  flowState.agent_mode = 'langchain';
  if (customerSnapshot) flowState.customer_snapshot = customerSnapshot;
  flowState.last_intent_prediction = { ...prediction, at: Date.now() };

  const finalAwaiting      = awaiting || null;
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
    meta: { trace_id: traceId, mode: 'langchain_agent', analysis: analysis || null,
            customer_snapshot: customerSnapshot || null, promotion: promotion || null, prediction,
            loop: buildLoopRecord({
              trace, timings: { ...timings, persist: Date.now() - t, total: Date.now() - t0 },
              toolRuns, userText: inbound?.message || '', reply: finalReply, stage: stage || 'respond',
              awaiting: finalAwaiting, intent: completedIntentName, confidence, channel: trace.channel,
            }) },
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
  };
  if (returnTrace) response.trace = { ...trace, finished_at: Date.now(), timings };
  return response;
}

async function handleFatal({ err, session, scope, inbound, traceId, timings, t0, trace, returnTrace, L, turnBefore }) {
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
          meta: { trace_id: traceId, mode: 'langchain', error: String(err?.message || err),
            loop: { ...buildLoopRecord({ trace, timings: { ...timings, total: Date.now() - t0 },
              userText: inbound?.message || '', reply: fallbackReply, stage: 'fallback', channel: trace?.channel }),
            fatal: String(err?.message || err).slice(0, 240) } },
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

function captureSessionState(session) {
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

function summarizeSession(session) {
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

function buildTurnContext(session) {
  const history = session?.flow_state?.turn_context;
  return Array.isArray(history) ? history.slice(-6) : [];
}

function normalizePendingAction(value) {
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

function asObject(value) {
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

function makeLogger(traceId, base = {}) {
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

async function loadSettings() {
  const row = await cached(currentTenant(), 'ai_settings', 30, async () =>
    (await q(`SELECT * FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`))[0] || {});
  return normalizeRuntimeSettings(row, config);
}

async function loadIntents() {
  const rows = await cached(currentTenant(), 'active_intents', 30, () => q(
    `SELECT * FROM ai_intents WHERE is_active AND deleted_at IS NULL ORDER BY priority DESC, name ASC`,
  ));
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

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }
  return [];
}

async function insertMessage({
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
