import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import { context } from './context.js';
import { understand } from './understand.js';
import { plan } from './plan.js';
import { clarify } from './clarify.js';
import { processTurn } from './process.js';
import { respond } from './respond.js';
import { guard } from './guard.js';
import { next, persist } from './next.js';
import { handleFatal } from './support.js';
import { emitProgress } from '../../runtime/progress.js';

const names = (list) => (list || []).map((s) => (typeof s === 'string' ? s : s?.name)).filter(Boolean);

/** Stages in order, each with what the Playground shows about its outcome. */
const STAGES = [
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

// The existing stages share one in-process Turn context, including its ledger and logger.
const TurnGraph = Annotation.Root({ turn: Annotation() });

export function fixedTurn(turn) {
  return Boolean(turn.injection || turn.offScope || turn.bareAnswer || turn.closing || turn.pendingDecision === 'cancel');
}

async function traceStage(turn, stage, run) {
  const started = Date.now();
  emitProgress({ kind: 'stage', stage: stage.name, phase: 'start' });
  try {
    await run(turn);
  } finally {
    let outcome = null;
    try { outcome = stage.outcome(turn); } catch { /* A summary never breaks a Turn. */ }
    const ms = Date.now() - started;
    turn.trace.pipeline.push({ stage: stage.name, ms, outcome });
    emitProgress({ kind: 'stage', stage: stage.name, phase: 'done', ms, outcome });
  }
}

const graph = new StateGraph(TurnGraph);
for (const stage of STAGES) {
  graph.addNode(stage.name, async ({ turn }) => {
    // Persist completes the existing 'next' trace span.
    if (stage.name === 'next') await stage.run(turn);
    else await traceStage(turn, stage, stage.run);
    return { turn };
  });
}
graph.addNode('persist', async ({ turn }) => {
  await traceStage(turn, STAGES.at(-1), persist);
  return { turn };
});
graph.addEdge(START, 'context');
graph.addConditionalEdges('context', ({ turn }) => turn.response ? END : 'understand', [END, 'understand']);
graph.addEdge('understand', 'plan');
graph.addConditionalEdges('plan', ({ turn }) => {
  if (!fixedTurn(turn)) return 'clarify';
  turn.effectiveAction = 'respond';
  turn.awaitingConfirmation = false;
  turn.agentResult = { reply: '', toolRuns: [], iterations: 0, trace: null };
  return 'respond';
}, ['clarify', 'respond']);
graph.addEdge('clarify', 'process');
graph.addEdge('process', 'respond');
graph.addEdge('respond', 'guard');
graph.addEdge('guard', 'next');
graph.addEdge('next', 'persist');
graph.addEdge('persist', END);

const turnGraph = graph.compile();

export async function runPipeline(turn) {
  turn.trace.pipeline = [];
  try {
    const result = await turnGraph.invoke({ turn });
    return result.turn.response;
  } catch (err) {
    const { session, scope, inbound, traceId, timings, t0, trace, returnTrace, L, turnBefore } = turn;
    return handleFatal({ err, session, scope, inbound, traceId, timings, t0, trace, returnTrace, L, turnBefore });
  }
}
