// The agent turn as a pipeline of stages (Studio v2 §3). Every stage takes the turn state,
// reads what it needs and writes back what it settles. A stage may end the turn early by
// setting state.response. trace.pipeline records each stage's time and outcome for the
// Playground.
import { context } from './context.js';
import { understand } from './understand.js';
import { plan } from './plan.js';
import { clarify } from './clarify.js';
import { processTurn } from './process.js';
import { respond } from './respond.js';
import { guard } from './guard.js';
import { next } from './next.js';
import { handleFatal } from './support.js';
import { emitProgress } from '../../runtime/progress.js';

const names = (list) => (list || []).map((s) => (typeof s === 'string' ? s : s?.name)).filter(Boolean);

/** Stages in order, each with what the Playground shows about its outcome. */
export const STAGES = [
  { name: 'context', run: context, outcome: (s) => ({
    intent: s.currentIntent?.name || null,
    context: s.trace?.context?.source || null,
    flow: s.resolvedMode || null,
    pending: s.pendingDecision || null,
  }) },
  { name: 'understand', run: understand, outcome: (s) => ({
    intent: s.cls?.intent || null,
    action: s.cls?.action || null,
    confidence: s.cls?.confidence ?? null,
  }) },
  { name: 'plan', run: plan, outcome: (s) => ({
    intent: s.resolvedIntentRow?.name || null,
    action: s.cls?.action || null,
    reason: s.cls?.reason || null,
    missing: names(s.cls?.missingSlots),
  }) },
  { name: 'clarify', run: clarify, outcome: (s) => ({
    action: s.effectiveAction || null,
    confirm: Boolean(s.awaitingConfirmation),
    tools: [...(s.allowedToolNames || [])],
  }) },
  { name: 'process', run: processTurn, outcome: (s) => ({
    tools: (s.agentResult?.toolRuns || []).map((r) => ({ tool: r.tool, ok: r.ok !== false, ...(r.preview ? { preview: true } : {}) })),
  }) },
  { name: 'respond', run: respond, outcome: (s) => ({
    stage: s.composed?.stage || null,
    awaiting: s.composed?.awaiting || null,
    template: Boolean(s.replyTemplate),
  }) },
  { name: 'guard', run: guard, outcome: (s) => ({
    found: s.responsePlan?.found?.length ?? 0,
    dropped: s.trace?.stages?.guard?.dropped?.length || 0,
    templated: Boolean(s.trace?.stages?.guard?.rendered),
  }) },
  { name: 'next', run: next, outcome: (s) => ({
    next_intent: s.response?.next_intent || null,
  }) },
];

export async function runPipeline(state, stages = STAGES) {
  const pipeline = [];
  state.trace.pipeline = pipeline;
  try {
    for (const stage of stages) {
      const started = Date.now();
      emitProgress({ kind: 'stage', stage: stage.name, phase: 'start' });
      try {
        await stage.run(state);
      } finally {
        let outcome = null;
        try { outcome = stage.outcome?.(state) ?? null; } catch { /* a summary never breaks a turn */ }
        pipeline.push({ stage: stage.name, ms: Date.now() - started, outcome });
        emitProgress({ kind: 'stage', stage: stage.name, phase: 'done', ms: Date.now() - started, outcome });
      }
      if (state.response) break;
    }
    return state.response;
  } catch (err) {
    const { session, scope, inbound, traceId, timings, t0, trace, returnTrace, L, turnBefore } = state;
    return await handleFatal({ err, session, scope, inbound, traceId, timings, t0, trace, returnTrace, L, turnBefore });
  }
}
