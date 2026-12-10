// Turns an API turn response into the seven loop stages the Playground shows
// (understand, plan, clarify, process, review, respond, next). The rules match
// docs/architecture.md and the agent's meta.loop record (api/src/langchain/loopRecord.js).
import type { Candidate, LoopRecord, PipelineRun, PlaygroundTurn, ResponsePlanRecord, RetrievalHit, ToolRun } from './api/turns';

export type StageStatus = 'done' | 'warn' | 'fail' | 'ask' | 'skip';
export type StageKey = 'understand' | 'plan' | 'clarify' | 'process' | 'review' | 'respond' | 'next';

export type Stage = { key: StageKey; label: string; status: StageStatus; detail: string; ms: number | null };

export type ToolCall = {
  tool: string; args: Record<string, unknown>; ok: boolean; write: boolean; ms: number | null;
  summary: string; error: string | null; output: unknown;
};

export type Hit = { id?: string; intent: string | null; text: string; reply: string | null; score: number | null };

export type TurnView = {
  messageId: string | null;
  inboundId: string | null;
  intent: string | null;
  scope: string | null;
  confidence: number | null;
  routedBy: string;
  /** What the agent waits for: a yes/no, details (slots), a person (handoff), or another answer. */
  awaiting: Awaiting;
  missing: string[];
  /** Slots the reply asked for (meta.loop outcome), falling back to the classifier's missing list. */
  requestedSlots: string[];
  candidates: Candidate[];
  ambiguous: boolean;
  forced: boolean;
  stages: Stage[];
  tools: ToolCall[];
  guards: string[];
  unverified: string[];
  hits: { promoted: Hit[]; knowledge: Hit[]; examples: Hit[] };
  models: LoopRecord['models'];
  language: LoopRecord['language'];
  totalMs: number | null;
  nextIntent: string | null;
  trainMode: string | null;
  /** The stages the agent ran, when the turn recorded them (newer turns). */
  pipeline: PipelineRun[];
  /** What the turn did and found, after the guard's source check. */
  plan: ResponsePlanRecord | null;
  loop: LoopRecord;
};

export type Awaiting = 'confirmation' | 'slots' | 'handoff' | 'answer' | null;

/** The agent's awaiting value as the Studio shows it. The composer says 'slot'; older turns 'slots'. */
export function awaitingKind(raw: string | null | undefined): Awaiting {
  if (!raw) return null;
  if (raw === 'confirmation') return 'confirmation';
  if (raw === 'slot' || raw === 'slots' || raw === 'details') return 'slots';
  if (raw === 'handoff') return 'handoff';
  return 'answer';
}

export const STAGE_LABEL: Record<StageKey, string> = {
  understand: 'Understand', plan: 'Plan', clarify: 'Clarify', process: 'Process', review: 'Guard', respond: 'Respond', next: 'Next',
};

const n = (v: unknown): number | null => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
const score = (h: RetrievalHit) => {
  const s = h.composite_score ?? h.score ?? h.similarity;
  return s == null ? null : Number(Number(s).toFixed(3));
};
const toHits = (arr: unknown): Hit[] => (Array.isArray(arr) ? (arr as RetrievalHit[]) : []).slice(0, 6).map((h) => ({
  id: h.id, intent: h.intent ?? null, text: h.user_text || h.context_text || h.text || '', reply: h.response_text ?? null, score: score(h),
}));

/** Write tools as the POS integration names them (docs/pos-integration.md). */
const WRITE_TOOL = /\.(create|cancel|record|update|adjust|stop)$|^customer\.create$|^payment\.record$/;

export function toolCalls(runs: ToolRun[] | undefined, loop: LoopRecord): ToolCall[] {
  // A turn rebuilt from stored messages has no live results: meta.loop kept which tools ran.
  if (!runs?.length && loop.tools?.length) {
    return loop.tools.map((t) => ({
      tool: t.tool || 'tool', args: {}, ok: t.ok, write: Boolean(t.write ?? WRITE_TOOL.test(t.tool || '')),
      ms: n(t.ms), summary: t.ok ? 'ok' : 'failed', error: t.error, output: null,
    }));
  }
  return (runs || []).map((r, i) => {
    const name = r.tool || r.call?.name || 'tool';
    const ok = r.ok !== false && r.result?.ok !== false;
    const fromLoop = loop.tools?.[i];
    return {
      tool: name,
      args: r.call?.args || {},
      ok,
      write: Boolean(fromLoop?.write ?? r.write ?? WRITE_TOOL.test(name)),
      ms: n(fromLoop?.ms ?? r.ms),
      summary: (typeof r.result?.message === 'string' && r.result.message) || (ok ? 'ok' : 'failed'),
      error: (r.result?.error as string) || r.error || fromLoop?.error || null,
      output: r.result?.data ?? r.result ?? null,
    };
  });
}

export function viewTurn(r: PlaygroundTurn): TurnView {
  const loop: LoopRecord = r.outbound?.meta?.loop || {};
  const route = loop.route || {};
  const t = { ...(r.timings || {}), ...(loop.timings || {}) } as Record<string, number | null | undefined>;
  const stages = (r.trace?.stages || {}) as Record<string, Record<string, unknown>>;
  const results = ((stages.retrieval?.results as Record<string, unknown>) || {});
  const tools = toolCalls(r.tool_runs, loop);
  const guards = loop.guards || [];
  const unverified = loop.grounding_unverified || [];
  const conf = loop.confirmation || {};
  const missing = route.missing_slots || [];
  const rawAwaiting = r.awaiting || loop.outcome?.awaiting || null;
  const awaiting = awaitingKind(rawAwaiting);
  const requestedSlots = loop.outcome?.requested_slots?.length ? loop.outcome.requested_slots : awaiting === 'slots' ? missing : [];
  const candidates = r.candidates?.length ? r.candidates : route.candidates ?? [];
  const confidence = r.confidence ?? route.confidence ?? null;
  const fallback = /fallback/.test(r.intent || '') || route.action === 'fallback';
  const routedBy = route.routed_by || r.prediction?.source || 'classifier';
  const lang = loop.language;

  const stage = (key: StageKey, status: StageStatus, detail: string, ms?: unknown): Stage =>
    ({ key, label: STAGE_LABEL[key], status, detail, ms: n(ms) });

  // Newer turns record each stage's own time: prefer it to the coarse timings.
  const pipeline = Array.isArray(loop.pipeline) ? loop.pipeline : [];
  const ran = Object.fromEntries(pipeline.map((p) => [p.stage, p]));
  const msOf = (...names: string[]) => {
    const vals = names.map((s) => ran[s]?.ms).filter((v): v is number => typeof v === 'number');
    return vals.length ? vals.reduce((a, b) => a + b, 0) : null;
  };
  const plan = loop.plan ?? null;

  const list: Stage[] = [
    stage('understand', 'done',
      `Language ${lang?.in || r.session?.dialect || 'unknown'}${lang?.match === false ? ', reply language differs' : ''}; customer ${r.session?.contact_number ? 'looked up by phone' : 'not given'}`,
      msOf('context') ?? t.customer),
    stage('plan', fallback ? 'warn' : 'done',
      `${r.intent || 'No intent'} at ${confidence != null ? Number(confidence).toFixed(2) : 'n/a'}, routed by ${routedBy.replace(/_/g, ' ')}${loop.models?.classify ? ` (${loop.models.classify})` : ''}${loop.models?.extract ? `; slots by ${loop.models.extract}` : ''}`,
      msOf('understand', 'plan') ?? ((Number(t.classify) || 0) + (Number(t.retrieve) || 0) || null)),
    awaiting
      ? stage('clarify', 'ask', awaiting === 'confirmation' ? `Waiting for a yes before ${conf.tool || 'the write'}`
        : awaiting === 'handoff' ? 'Handed to the store team'
          : awaiting === 'slots' ? `Asking for ${requestedSlots.join(', ') || 'missing details'}` : 'Waiting for the customer\'s answer')
      : stage('clarify', 'done', 'Nothing missing', msOf('clarify')),
    tools.length
      ? stage('process', tools.some((c) => !c.ok) ? 'fail' : 'done', tools.map((c) => `${c.tool}${c.ok ? '' : ' (failed)'}`).join(', '), msOf('process') ?? t.agent)
      : stage('process', 'skip', 'No tool called', msOf('process') ?? t.agent),
    stage('review', unverified.length || plan?.dropped.length ? 'warn' : 'done',
      [guards.length ? `Guards: ${guards.map((g) => g.replace(/_/g, ' ')).join(', ')}` : 'No guard fired', unverified.length ? `unverified: ${unverified.join(', ')}` : '',
        plan ? `${plan.found.length} tool fact${plan.found.length === 1 ? '' : 's'} checked${plan.dropped.length ? `, ${plan.dropped.length} dropped` : ''}${plan.templated ? ', answer template used' : ''}` : '',
      ].filter(Boolean).join('; '), msOf('guard')),
    stage('respond', 'done', `${loop.models?.compose || 'Composer'}, ${loop.outcome?.reply_length ?? (r.reply || '').length} characters`, msOf('respond') ?? t.compose),
    stage('next', r.next_intent ? 'done' : 'skip', r.next_intent ? `Expects ${r.next_intent} next` : 'No next intent predicted', t.persist),
  ];

  return {
    messageId: r.outbound?.id ?? null,
    inboundId: r.inbound?.id ?? null,
    intent: r.intent ?? null,
    scope: r.scope ?? null,
    confidence: confidence != null ? Number(confidence) : null,
    routedBy,
    awaiting,
    missing,
    requestedSlots,
    candidates,
    ambiguous: route.ambiguous === true,
    forced: route.forced === true,
    stages: list,
    tools,
    guards,
    unverified,
    hits: { promoted: toHits(results.promoted), knowledge: toHits(results.knowledge), examples: toHits(results.examples) },
    models: loop.models,
    language: lang,
    totalMs: n(t.total),
    nextIntent: r.next_intent ?? null,
    trainMode: r.train_mode ?? null,
    pipeline,
    plan,
    loop,
  };
}
