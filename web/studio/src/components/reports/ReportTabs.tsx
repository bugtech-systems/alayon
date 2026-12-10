'use client';
// The Reports tabs that answer "what should I train next?", "where do conversations go?"
// and "what did each stage of the agent loop do?". Data: /analytics/loop/{training,flows,stages}.
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api/client';
import { Card, CardBody, CardTitle } from '@/components/ui/Card';
import { Stat, StatGrid } from '@/components/ui/Stat';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Loading, LoadError } from '@/components/ui/State';
import { duration, words } from '@/lib/format';
import { ConfidenceHistogram, HBars, OutcomeBar, STATUS, STORE_COLORS, StackedColumns, TransitionHeatmap, type Series } from './charts';
import { FlowDiagram, type FlowLink, type FlowNode } from './FlowDiagram';

const endpoint = '/analytics/loop';

/** A report section: titled card with its explanation. */
export function Section({ title, sub, children, action }: { title: string; sub?: string; children: React.ReactNode; action?: React.ReactNode }) {
  return <Card><CardTitle title={title} sub={sub} actions={action} /><CardBody>{children}</CardBody></Card>;
}

function bucketFormat(bucketMs: number) {
  const f = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', ...(bucketMs < 86_400_000 ? { hour: 'numeric' } : {}) });
  return (t: number) => f.format(t);
}

/** Rows keyed by bucket from long-format rows ({bucket, key, n}), with every period of the range present. */
function pivot<T extends { bucket: number }>(rows: T[], keyOf: (r: T) => Record<string, number>, range?: { from: number; to: number; bucket_ms: number }) {
  const map = new Map<number, Record<string, number>>();
  if (range && rows.length) {
    // Empty periods are drawn as zero so the axis is continuous time, not just the busy days.
    for (let b = Math.floor(range.from / range.bucket_ms) * range.bucket_ms; b <= range.to; b += range.bucket_ms) map.set(b, {});
  }
  for (const r of rows) {
    const v = map.get(r.bucket) ?? {};
    for (const [k, n] of Object.entries(keyOf(r))) v[k] = (v[k] ?? 0) + n;
    map.set(r.bucket, v);
  }
  return [...map].sort((a, b) => a[0] - b[0]).map(([bucket, values]) => ({ bucket, values }));
}

/* ── Training ─────────────────────────────────────────────── */

type Training = {
  range: { from: number; to: number; bucket_ms: number };
  feedback: { bucket: number; good: number; bad: number; corrected: number }[];
  suggestions: { kind: string; status: string; n: number }[];
  pending_review: number;
  memory_added: { bucket: number; store: string; n: number }[];
  memory: { store: string; n: number; active: number; avg_quality: number | null; demoted: number; boosted: number }[];
  intents: { intent: string; turns: number; avg_confidence: number | null; fallback: number; asked: number; good: number; bad: number; corrected: number; tool_failed: number; memory: number; need: number }[];
};

const FEEDBACK_SERIES: Series[] = [
  { key: 'good', label: 'Rated good', color: STATUS.answered.color },
  { key: 'corrected', label: 'Corrected', color: STATUS.asked.color },
  { key: 'bad', label: 'Rated bad', color: STATUS.fallback.color, hatched: true },
];
const SUGGESTION_KIND: Record<string, string> = { intent_example: 'Intent picks', preferred_reply: 'Preferred replies', reply_correction: 'Reply corrections' };

export function TrainingTab({ query, onTrace, onTurns }: { query: string; onTrace: (intent: string) => void; onTurns: (intent: string) => void }) {
  const r = useQuery({ queryKey: ['loop-reports', 'training', query], queryFn: ({ signal }) => api<Training>(`${endpoint}/training?${query}`, { signal }) });
  if (r.isPending) return <Loading rows={4} />;
  if (r.error) return <LoadError what="the training report" error={r.error} onRetry={() => void r.refetch()} />;
  const d = r.data;
  const fmt = bucketFormat(d.range.bucket_ms);
  const totals = d.feedback.reduce((a, f) => ({ good: a.good + f.good, bad: a.bad + f.bad, corrected: a.corrected + f.corrected }), { good: 0, bad: 0, corrected: 0 });
  const approved = d.suggestions.filter((s) => s.status === 'approved').reduce((a, s) => a + s.n, 0);
  const decided = d.suggestions.filter((s) => s.status !== 'pending').reduce((a, s) => a + s.n, 0);
  const memoryStores = Object.keys(STORE_COLORS).filter((k) => d.memory_added.some((m) => m.store === k && m.n > 0));
  const maxNeed = Math.max(0.01, ...d.intents.map((i) => i.need));
  const kinds = [...new Set(d.suggestions.map((s) => s.kind))];
  return (
    <div className="space-y-3">
      <Card><CardBody>
        <StatGrid>
          <Stat label="Ratings in range" value={totals.good + totals.bad + totals.corrected} hint={`${totals.good} good, ${totals.bad} bad, ${totals.corrected} corrected`} />
          <Stat label="Waiting in Review" value={d.pending_review} tone={d.pending_review > 0 ? 'bad' : undefined} hint={d.pending_review ? 'Approve or reject in Review' : 'Inbox is clear'} />
          <Stat label="Review decisions" value={`${approved} / ${decided}`} hint="approved / decided in range" />
          <Stat label="Training memory" value={d.memory.reduce((a, m) => a + m.active, 0)} hint={d.memory.map((m) => `${m.n} ${STORE_COLORS[m.store]?.label.toLowerCase() ?? m.store}`).join(', ')} />
        </StatGrid>
      </CardBody></Card>

      <Section title="Train next" sub="Intents ranked by how much training would help: fallbacks, bad ratings, corrections, failed tools and low confidence, weighted by how often customers ask. Start at the top.">
        {d.intents.length === 0 ? <p className="text-sm text-muted">No turns in this range.</p> : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-muted">
                <tr className="text-left">
                  <th className="py-1.5 pr-3 font-normal">Intent</th>
                  <th className="py-1.5 pr-3 font-normal">Need</th>
                  <th className="py-1.5 pr-3 font-normal text-right">Turns</th>
                  <th className="py-1.5 pr-3 font-normal text-right">Confidence</th>
                  <th className="py-1.5 pr-3 font-normal text-right">Fell back</th>
                  <th className="py-1.5 pr-3 font-normal text-right">Asked</th>
                  <th className="py-1.5 pr-3 font-normal text-right">Good / bad</th>
                  <th className="py-1.5 pr-3 font-normal text-right">Corrected</th>
                  <th className="py-1.5 pr-3 font-normal text-right">Memory rows</th>
                  <th className="py-1.5 font-normal"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {d.intents.slice(0, 15).map((i) => (
                  <tr key={i.intent}>
                    <td className="py-1.5 pr-3 text-foreground">{words(i.intent)}</td>
                    <td className="py-1.5 pr-3 w-32">
                      <span className="block h-2 rounded-full bg-surface-2" title={`Need score ${i.need}`}>
                        <span className="block h-full rounded-full bg-brand-400" style={{ width: `${Math.max(3, (i.need / maxNeed) * 100)}%` }} />
                      </span>
                    </td>
                    <td className="py-1.5 pr-3 text-right tnum">{i.turns}</td>
                    <td className={`py-1.5 pr-3 text-right tnum ${i.avg_confidence != null && i.avg_confidence < 0.6 ? 'text-danger' : ''}`}>{i.avg_confidence?.toFixed(2) ?? '—'}</td>
                    <td className={`py-1.5 pr-3 text-right tnum ${i.fallback ? 'text-danger' : 'text-muted-2'}`}>{i.fallback ? `${STATUS.fallback.icon} ${i.fallback}` : '0'}</td>
                    <td className="py-1.5 pr-3 text-right tnum">{i.asked}</td>
                    <td className="py-1.5 pr-3 text-right tnum">{i.good} / {i.bad}</td>
                    <td className="py-1.5 pr-3 text-right tnum">{i.corrected}</td>
                    <td className={`py-1.5 pr-3 text-right tnum ${i.memory < 3 ? 'text-warning' : ''}`} title={i.memory < 3 ? 'Few examples or facts for this intent' : undefined}>{i.memory}</td>
                    <td className="py-1.5 text-right whitespace-nowrap">
                      {i.intent !== '?' && <>
                        <Button size="sm" variant="ghost" onClick={() => onTrace(i.intent)}>Trace flow</Button>
                        <Button size="sm" variant="ghost" onClick={() => onTurns(i.intent)}>Turns</Button>
                      </>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <div className="grid gap-3 lg:grid-cols-2">
        <Section title="Feedback over time" sub="Ratings and corrections trainers gave in each period. Bad ratings are hatched.">
          <StackedColumns label="Feedback per period" series={FEEDBACK_SERIES} format={fmt}
            rows={pivot(d.feedback, (f) => ({ good: f.good, corrected: f.corrected, bad: f.bad }), d.range)} empty="No ratings in this range. Rate replies in Chat or the Playground." />
        </Section>
        <Section title="Memory added" sub="New training rows per period, by memory store: what the agent learned.">
          <StackedColumns label="Memory rows added per period" format={fmt}
            series={memoryStores.map((k) => ({ key: k, label: STORE_COLORS[k].label, color: STORE_COLORS[k].color }))}
            rows={pivot(d.memory_added, (m) => ({ [m.store]: m.n }), d.range)} empty="Nothing was added to memory in this range." />
        </Section>
        <Section title="Memory health" sub="Rows per store and how feedback has weighted them. Boosted rows rank higher; demoted rows rank lower.">
          <ul className="space-y-2 text-xs">
            {d.memory.map((m) => {
              const c = STORE_COLORS[m.store];
              return (
                <li key={m.store} className="grid grid-cols-[110px_1fr_auto] items-center gap-3">
                  <span className="flex items-center gap-1.5 text-foreground"><span aria-hidden className="h-2.5 w-2.5 rounded-sm" style={{ background: c?.color ?? 'var(--muted-2)' }} />{c?.label ?? m.store}</span>
                  <span className="text-muted">{m.active} active{m.n !== m.active ? ` of ${m.n}` : ''}{m.avg_quality != null ? `, average weight ${m.avg_quality.toFixed(2)}` : ''}</span>
                  <span className="flex gap-1">
                    {m.boosted > 0 && <Badge tone="green">{m.boosted} boosted</Badge>}
                    {m.demoted > 0 && <Badge tone="red">{m.demoted} demoted</Badge>}
                  </span>
                </li>
              );
            })}
          </ul>
        </Section>
        <Section title="Review decisions" sub="What trainers picked or corrected, and what an owner did with it, in this range.">
          {kinds.length === 0 ? <p className="text-sm text-muted">Nothing was sent to Review in this range.</p> : (
            <ul className="space-y-2 text-xs">
              {kinds.map((k) => {
                const of = (st: string) => d.suggestions.find((s) => s.kind === k && s.status === st)?.n ?? 0;
                return (
                  <li key={k} className="grid grid-cols-[130px_1fr] items-center gap-3">
                    <span className="text-foreground">{SUGGESTION_KIND[k] ?? words(k)}</span>
                    <span className="flex flex-wrap gap-1.5">
                      <Badge tone="green">{STATUS.answered.icon} {of('approved')} approved</Badge>
                      <Badge tone="yellow">{of('pending')} waiting</Badge>
                      <Badge tone="slate">{of('rejected')} rejected</Badge>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </Section>
      </div>
    </div>
  );
}

/* ── Intent flows ─────────────────────────────────────────── */

type Flows = {
  sessions: number;
  paths: { path: string[]; more: boolean; sessions: number; turns: number; avg_turns: number; ended: { answered: number; asked: number; fallback: number }; example_session: string }[];
  nodes: FlowNode[];
  links: FlowLink[];
  entries: { intent: string; sessions: number }[];
  exits: { intent: string; outcome: 'answered' | 'asked' | 'fallback'; sessions: number }[];
};

export function FlowsTab({ query, transitions, onIntent, onSession, lanes }: {
  query: string;
  transitions: { from_intent: string; to_intent: string; turns: number }[];
  onIntent: (intent: string) => void;
  onSession: (session: string) => void;
  lanes: React.ReactNode;
}) {
  const r = useQuery({ queryKey: ['loop-reports', 'flows', query], queryFn: ({ signal }) => api<Flows>(`${endpoint}/flows?${query}`, { signal }) });
  if (r.isPending) return <Loading rows={4} />;
  if (r.error) return <LoadError what="the intent flows" error={r.error} onRetry={() => void r.refetch()} />;
  const d = r.data;
  const dropOffs = d.exits.filter((e) => e.outcome !== 'answered').slice(0, 8);
  return (
    <div className="space-y-3">
      <Section title="Intent flow" sub={`${d.sessions} session${d.sessions === 1 ? '' : 's'}, left to right: the intent at each step (a run of the same intent is one step) and how the session ended. Hover a band or intent to trace it; select an intent to filter the whole report.`}>
        <FlowDiagram nodes={d.nodes} links={d.links} onIntent={onIntent} />
      </Section>
      <div className="grid gap-3 lg:grid-cols-2">
        <Section title="Common paths" sub="The intent sequences customers follow most, and how those sessions ended. Fell back is hatched.">
          {d.paths.length === 0 ? <p className="text-sm text-muted">No sessions yet.</p> : (
            <ul className="space-y-2.5">
              {d.paths.map((p) => (
                <li key={p.path.join('>') + p.more} className="space-y-1">
                  <div className="flex items-start justify-between gap-3 text-xs">
                    <span className="flex flex-wrap items-center gap-1 text-foreground">
                      {p.path.map((s, i) => <span key={i} className="flex items-center gap-1">{i > 0 && <span aria-hidden className="text-muted-2">›</span>}<span className="rounded bg-surface-2 px-1.5 py-0.5">{words(s)}</span></span>)}
                      {p.more && <span className="text-muted-2">› …</span>}
                    </span>
                    <span className="shrink-0 text-muted tnum">{p.sessions} session{p.sessions === 1 ? '' : 's'}, {p.avg_turns} turns avg</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <OutcomeBar ended={p.ended} />
                    <Button size="sm" variant="ghost" className="shrink-0" onClick={() => onSession(p.example_session)}>Example</Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Section>
        <div className="space-y-3">
          <Section title="Where conversations start" sub="The first intent of each session.">
            <HBars rows={d.entries.slice(0, 8).map((e) => ({ label: words(e.intent), value: e.sessions, note: `${e.sessions} sessions started with ${words(e.intent)}` }))} empty="No sessions yet." />
          </Section>
          <Section title="Where conversations stall" sub="The last intent of sessions that ended waiting on the customer or falling back: drop-off points worth training.">
            <HBars empty="Every session ended with an answer."
              rows={dropOffs.map((e) => ({ label: `${STATUS[e.outcome].icon} ${words(e.intent)}`, value: e.sessions, color: STATUS[e.outcome].color, note: `${e.sessions} sessions ended at ${words(e.intent)}: ${STATUS[e.outcome].label.toLowerCase()}` }))} />
          </Section>
        </div>
      </div>
      <Section title="Intent patterns" sub="How often one intent followed another in the same session. Darker is more often.">
        <TransitionHeatmap rows={transitions} />
      </Section>
      <Section title="Conversations" sub="Each row is a session and each block one turn, in order. Select a block for its flowchart.">
        {lanes}
      </Section>
    </div>
  );
}

/* ── Agent loop ───────────────────────────────────────────── */

type Stages = {
  stages: { stage: string; runs: number; p50_ms: number | null; p95_ms: number | null; outcomes: { outcome: string; n: number }[] }[];
  routed_by: { key: string; n: number }[];
  guards: { key: string; n: number }[];
  tools: { tool: string; write: boolean; calls: number; ok: number; p50_ms: number | null; success_rate: number | null }[];
  tool_errors: { tool: string; error: string; n: number; example_turn: string }[];
  confidence: { bin: number; n: number; fallback: number }[];
};

const STAGE_HELP: Record<string, string> = {
  context: 'Loads the session, customer and memory',
  understand: 'Classifies the intent and pulls out details',
  plan: 'Applies details, thresholds and the mode',
  clarify: 'Decides to ask, confirm or go ahead',
  process: 'Runs the procedure and tools',
  respond: 'Writes the reply',
  guard: 'Checks the reply against what tools found',
  next: 'Predicts the next intent and saves the turn',
};

export function LoopTab({ query, latency, turns, onTurn }: {
  query: string;
  latency: { stage: string; p50: number | null }[];
  turns: number;
  onTurn: (id: string) => void;
}) {
  const r = useQuery({ queryKey: ['loop-reports', 'stages', query], queryFn: ({ signal }) => api<Stages>(`${endpoint}/stages?${query}`, { signal }) });
  if (r.isPending) return <Loading rows={4} />;
  if (r.error) return <LoadError what="the agent loop report" error={r.error} onRetry={() => void r.refetch()} />;
  const d = r.data;
  const first = d.stages[0]?.runs || turns || 1;
  return (
    <div className="space-y-3">
      <Section title="The agent loop, stage by stage" sub="Every turn runs these stages in order and stops early once it has a reply (a refusal, a question). The bar is how many turns reached each stage; chips are what the stage did.">
        {d.stages.length === 0 ? <p className="text-sm text-muted">No stage records in this range. Turns record their stages since Studio v2.</p> : (
          <ol className="space-y-2.5">
            {d.stages.map((s, i) => (
              <li key={s.stage} className="grid gap-2 md:grid-cols-[150px_minmax(0,1fr)_120px] md:items-center">
                <div className="text-xs">
                  <span className="text-muted-2 tnum">{i + 1}.</span> <span className="font-medium text-foreground">{s.stage}</span>
                  <p className="text-muted-2">{STAGE_HELP[s.stage] ?? ''}</p>
                </div>
                <div className="space-y-1">
                  <span className="block h-2.5 rounded-full bg-surface-2" title={`${s.runs} of ${first} turns reached ${s.stage}`}>
                    <span className="block h-full rounded-full bg-brand-400" style={{ width: `${Math.max(2, (s.runs / first) * 100)}%` }} />
                  </span>
                  <span className="flex flex-wrap gap-1">
                    {s.outcomes.map((o) => <span key={o.outcome} className="rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-muted" title={`${o.n} turns`}>{o.outcome} <span className="text-muted-2 tnum">{o.n}</span></span>)}
                  </span>
                </div>
                <div className="text-right text-xs tnum text-muted">{s.runs} turns<br />median {duration(s.p50_ms)}, p95 {duration(s.p95_ms)}</div>
              </li>
            ))}
          </ol>
        )}
      </Section>
      <div className="grid gap-3 lg:grid-cols-2">
        <Section title="How confident the routing was" sub="Turns by the intent classifier's confidence. A fallback at high confidence means the intent was right but the agent had nothing grounded to say.">
          <ConfidenceHistogram bins={d.confidence} />
        </Section>
        <Section title="Where the time goes" sub="Median time per part of the turn.">
          <HBars format={duration} rows={latency.flatMap(({ stage, p50 }) => stage === 'total' || p50 === null ? [] : [{ label: stage, value: p50 }])} />
        </Section>
        <Section title="How intents were picked" sub="What decided each turn's intent: the classifier, a trained example, a pending question, a forced pick.">
          <HBars rows={d.routed_by.map((x) => ({ label: words(x.key), value: x.n }))} empty="No routing recorded." />
        </Section>
        <Section title="Safety checks that stepped in" sub="Guards that changed or blocked a reply.">
          <HBars rows={d.guards.map((x) => ({ label: words(x.key), value: x.n, color: STATUS.asked.color }))} empty="No guard fired in this range." />
        </Section>
      </div>
      <Section title="Tools" sub="Every tool the loop called, how often it worked, and its median time. Write tools change the POS.">
        {d.tools.length === 0 ? <p className="text-sm text-muted">No tool calls in this range.</p> : (
          <ul className="space-y-1.5 text-xs">
            {d.tools.map((t) => (
              <li key={t.tool} className="grid grid-cols-[minmax(120px,30%)_1fr_auto] items-center gap-3">
                <span className="flex items-center gap-1.5 truncate text-foreground font-mono">{t.tool}{t.write && <Badge tone="yellow">writes</Badge>}</span>
                <span className="flex h-2.5 gap-[2px] overflow-hidden rounded-full bg-surface-2" title={`${t.ok} of ${t.calls} worked`}>
                  <span className="h-full" style={{ width: `${(t.ok / t.calls) * 100}%`, background: STATUS.answered.color }} />
                  {t.calls - t.ok > 0 && <span className="h-full" style={{ width: `${((t.calls - t.ok) / t.calls) * 100}%`, background: `repeating-linear-gradient(45deg, ${STATUS.fallback.color} 0 2px, color-mix(in srgb, ${STATUS.fallback.color} 45%, var(--surface)) 2px 4px)` }} />}
                </span>
                <span className="tnum text-muted">{t.calls} calls, {t.success_rate ?? '—'}% ok, {duration(t.p50_ms)}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
      {d.tool_errors.length > 0 && <Section title="Tool errors" sub="The failures behind the red share above, most frequent first.">
        <ul className="divide-y divide-border text-xs">
          {d.tool_errors.map((e) => (
            <li key={`${e.tool}|${e.error}`} className="flex items-center gap-3 py-1.5">
              <span className="text-danger" aria-hidden>{STATUS.fallback.icon}</span>
              <span className="shrink-0 font-mono text-foreground">{e.tool}</span>
              <span className="min-w-0 flex-1 truncate text-muted" title={e.error}>{e.error || 'failed'}</span>
              <span className="tnum text-muted">{e.n}×</span>
              <Button size="sm" variant="ghost" onClick={() => onTurn(e.example_turn)}>View a turn</Button>
            </li>
          ))}
        </ul>
      </Section>}
    </div>
  );
}
