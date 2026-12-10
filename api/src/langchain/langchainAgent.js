// src/workflow/langchainAgent.js
'use strict';
import { id } from '../utils/ids.js';
import { runPipeline } from './pipeline/index.js';
import { DEFAULT_SCOPE, makeLogger } from './pipeline/support.js';

export { resolveConfirmationDecision } from './pipeline/support.js';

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
  let ctxAccum = null, turnCtx = null;

  const state = {
    sessionId, contactNumber, conversationId, customerId, userText, requestedScope, overrides,
    returnTrace, channel, t0, timings, traceId, L, trace,
    session, inbound, snapshot, customer, scope, cls, resolvedIntentRow, mergedSlots,
    intentTable, turnBefore, ctxAccum, turnCtx,
  };
  return runPipeline(state);
}
