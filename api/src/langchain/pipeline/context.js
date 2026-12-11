// Pipeline stage: context. Moved verbatim from runAgentChat (Studio v2 phase 3).
import { policyOf } from '../turnPolicy.js';
import { isBareYesNo, isClosing } from './fixedReplies.js';
import { detectLanguage } from '../loopRecord.js';
import { buildTurnContext as buildSessionContext } from '../turnContext.js';
import { loadSessionContext } from '../../runtime/sessionContext.js';
import { sanitizePhoneNumber } from '../../utils/helpers.js';
import { config } from '../../config.js';
import { getOrCreateSession } from '../session.js';
import { retrieveContext } from '../retrieve.js';
import { resolveCustomer } from '../customerState.js';
import { resolveActiveScope, resolveEntryIntent } from '../scopeRouter.js';
import { detectInjection, detectOffScope } from '../../ai/guards/guardrails.js';
import { openLedger, storedLedger } from '../../session/slots.js';
import { resolveTurnFlowMode, computeAllowedIntents } from '../flowRouter.js';
import { resolveModels } from '../models.js';
import { DEFAULT_INTENT, DEFAULT_SCOPE, LEGACY_INTENT_ALIASES, uniqueNames, captureSessionState, normalizePendingAction, resolveConfirmationDecision, loadSettings, loadIntents, insertMessage } from './support.js';

/**
 * Load what the turn starts from: settings, session, customer, session context, scope,
 * the inbound message, guardrail flags, intents, models, retrieval, the flow mode and any
 * pending yes/no decision.
 */
export async function context(state) {
  let { sessionId, contactNumber, conversationId, customerId, userText, requestedScope, overrides, channel, timings, traceId, trace, session, inbound, snapshot, customer, scope, intentTable, turnBefore, ctxAccum, turnCtx, settings, t, resolved, loadedCtx, routing, entry, injection, offScope, allIntents, intentsByName, pinnedIntent, currentIntent, models, classifyModel, composeModel, fallbackModel, nothingPending, isEntryTurn, ragResult, flowMode, ragIntentHints, allowedIntents, resolvedMode, expandedFrom, pendingDecision, stage, response } = state;
  try {
    settings = await loadSettings();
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
    session = await getOrCreateSession({
      sessionId, contactNumber, conversationId, customerId,
      // The Playground sends no session id only when the trainer starts a new conversation.
      fresh: channel === 'playground' && !sessionId,
    });
    session.current_intent = LEGACY_INTENT_ALIASES[session.current_intent] || session.current_intent;
    session.prev_intent = LEGACY_INTENT_ALIASES[session.prev_intent] || session.prev_intent;
    session.next_intent = LEGACY_INTENT_ALIASES[session.next_intent] || session.next_intent;
    // The slot ledger (session/slots.js): every slot with where it came from, and the tool results kept.
    state.ledger = openLedger(storedLedger(session), { session, contactNumber }).hydrate();
    session.slots = state.ledger.view();

    /* ── 2. Customer ── */
    t = Date.now();
    resolved = await resolveCustomer({
      customerId: customerId || session.customer_id,
      contactNumber: sanitizePhoneNumber(contactNumber || session.contact_number),
    });
    customer = resolved.customer;
    snapshot = resolved.snapshot;
    timings.customer = Date.now() - t;
    session.slots = state.ledger.hydrate({ customer }).view();
    turnBefore = captureSessionState(session);
    // Session context (Studio v2 §4): slot sources, recent intent frames and earlier tool
    // results, from Redis or the Postgres copy, pruned to this session's turn count.
    t = Date.now();
    loadedCtx = await loadSessionContext(session);
    ctxAccum = loadedCtx.accum;
    timings.context = Date.now() - t;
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
    routing = resolveActiveScope({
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

    entry = resolveEntryIntent({ customer, session, scope }) || {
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
    injection = detectInjection(userText);
    offScope = detectOffScope(userText);
    if (injection || offScope) {
      trace.recovery = { kind: injection ? 'injection' : 'off_scope' };
    }

    /* ── 6. Intents ── */
    allIntents = await loadIntents({ statuses: policyOf(state).intentStatuses });
    // An approval check sees the changed Intent as it would be once live.
    if (policyOf(state).candidate && overrides.candidate_row?.name === policyOf(state).candidate) {
      const candidate = { ...overrides.candidate_row, status: 'active', is_active: true };
      allIntents = [...allIntents.filter((i) => i.name !== candidate.name), candidate];
    }
    intentTable = allIntents;
    intentsByName = new Map(allIntents.map((i) => [i?.name, i]));

    pinnedIntent = intentsByName.get(session.current_intent);
    if (pinnedIntent) {
      session.current_intent = pinnedIntent.name;
      session.current_scope  = pinnedIntent.scope || scope;
      scope = session.current_scope;
    }

    currentIntent =
      pinnedIntent
      || (session.current_intent && intentsByName.get(session.current_intent))
      || (entry?.intent && intentsByName.get(entry.intent))
      || null;

    if (currentIntent) {
      session.current_intent = currentIntent.name;
      session.current_scope  = currentIntent.scope || scope;
      scope = session.current_scope;
    }

    // The context this turn starts from: every stage below reads the same object.
    turnCtx = buildSessionContext({
      session, accum: ctxAccum, channel: trace.channel,
      mode: policyOf(state).label,
      customer, userText, language: detectLanguage(userText), intentRow: currentIntent,
    });
    trace.context = { source: loadedCtx.source, latency_ms: timings.context, input: turnCtx };

    /* ── 7. Models (classify / compose / fallback) ── */
    models = await resolveModels({ intent: currentIntent, overrides, settings, config });
    classifyModel = models.classify;
    composeModel = models.compose;
    fallbackModel = models.fallback;
    trace.stages.models = {
      classify: classifyModel?.model_name || classifyModel?.name || settings.classifyModel || null,
      classify_alias: classifyModel?.name || null,
      extract: models.extract?.model_name || models.extract?.name || null,
      agent: models.agent?.model_name || models.agent?.name || null,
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
    nothingPending = !session.awaiting && !session.pending_action;
    // "Oo" with nothing to say yes to: answered as written, no tools (fixedReplies.js).
    state.bareAnswer = nothingPending && !injection && isBareYesNo(userText);
    if (state.bareAnswer) trace.recovery = { kind: 'bare_answer' };
    // "Salamat po, wala na": the customer is done. Close politely, even mid-question (the open
    // question is dropped); a POS write waiting for yes/no still needs its answer first.
    state.closing = !session.pending_action && !injection && !state.bareAnswer && isClosing(userText);
    if (state.closing) trace.closing = { awaiting_before: session.awaiting || null };
    isEntryTurn = !turnBefore.current_intent
      || ['help_menu', 'fallback'].includes(session.current_intent)
      || nothingPending;

    /* ── 8. Retrieval (3 kinds) ── */
    t = Date.now();
    ragResult = await retrieveContext({
      userText, scope,
      prevIntent: session.prev_intent || null,
      currentIntent: session.current_intent || null,
      slots: session.slots,
      entry: isEntryTurn,
      settings, customer,
      candidate: policyOf(state).candidate,
    });
    // Phrasings and examples of Intents this Turn may not use (drafts on a customer Channel,
    // retired Intents) never steer it.
    {
      const hidden = new Set((await loadIntents({ statuses: ['draft', 'retired'] }).catch(() => []))
        .map((i) => i.name).filter((n) => !intentsByName.has(n)));
      if (hidden.size) {
        const usable = (r) => !hidden.has(r?.current_intent || r?.intent);
        ragResult.promoted = ragResult.promoted.filter(usable);
        ragResult.examples = ragResult.examples.filter(usable);
      }
    }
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
    flowMode = resolveTurnFlowMode({ currentIntent, nothingPending, strictGrounding: policyOf(state).grounding === 'strict' });
    ragIntentHints = uniqueNames([
      ...ragResult.promoted, ...ragResult.knowledge,
    ]);
    ({ allowed: allowedIntents, mode: resolvedMode, expandedFrom } =
      computeAllowedIntents({
        currentIntent, flowMode, scope, allIntents,
        isEntry: isEntryTurn,
        ragIntentHints, fallbackIntentName: DEFAULT_INTENT,
      }));

    trace.stages.flow = {
      mode: resolvedMode,
      expanded_from: expandedFrom,
      allowed: allowedIntents.map((i) => i.name),
      rag_intent_hints: ragIntentHints,
    };

    pendingDecision = resolveConfirmationDecision(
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
  } finally {
    Object.assign(state, { sessionId, contactNumber, conversationId, customerId, userText, requestedScope, overrides, channel, timings, traceId, trace, session, inbound, snapshot, customer, scope, intentTable, turnBefore, ctxAccum, turnCtx, settings, t, resolved, loadedCtx, routing, entry, injection, offScope, allIntents, intentsByName, pinnedIntent, currentIntent, models, classifyModel, composeModel, fallbackModel, nothingPending, isEntryTurn, ragResult, flowMode, ragIntentHints, allowedIntents, resolvedMode, expandedFrom, pendingDecision, stage, response });
  }
}
