'use client';

import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { Page, PageHeader } from '@/components/layout/Page';
import { Card, CardBody, CardTitle } from '@/components/ui/Card';
import { Stat, StatGrid } from '@/components/ui/Stat';
import { Loading, LoadError } from '@/components/ui/State';
import { Empty } from '@/components/ui/Empty';
import { dateTime, duration, pct, words } from '@/lib/format';
import { api } from '@/lib/api/client';
import { Tabs } from '@/components/ui/Tabs';
import { Select } from '@/components/ui/Select';
import { Button } from '@/components/ui/Button';
import { ScenarioRuns } from '@/components/reports/ScenarioRuns';
import { Simulation } from '@/components/reports/Simulation';
import { ActivityColumns, HBars, ModeComparison, TransitionHeatmap, STATUS, type ModeStats } from '@/components/reports/charts';
import { IntentLanes } from '@/components/reports/IntentLanes';
import { TurnFlow as FlowChart } from '@/components/playground/TurnFlow';
import { PipelinePanel } from '@/components/playground/PipelinePanel';
import { viewTurn } from '@/lib/pipeline';
import type { LoopRecord, PlaygroundTurn } from '@/lib/api/turns';

type Summary = {
  totals: { turns: number; sessions: number; fallback_rate: number | null; guarded_rate?: number | null; avg_confidence?: number | null; rated_good: number; rated_bad: number; corrected: number };
  latency: { stage: string; p50: number | null }[];
  intents: { intent: string; turns: number; fallback: number }[];
  transitions: { from_intent: string; to_intent: string; turns: number }[];
  series: { bucket: number; turns: number; failures: number; p50_ms: number | null }[];
  range: { bucket_ms: number };
  confirmation: { asked: number; approved: number };
};
type Turn = {
  id: string;
  session_id: string;
  user_text: string | null;
  reply: string;
  intent: string | null;
  stage: string | null;
  created_at: number;
  loop: (LoopRecord & { mode?: string | null }) | null;
};
const endpoint = '/analytics/loop';

function ActivityTrend({ data }: { data: Summary }) {
  const rows = data.series ?? [];
  const format = new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric',
    ...(data.range.bucket_ms < 86_400_000 ? { hour: 'numeric' } : {}),
  });
  return <Section title="Turns over time" sub={`Each column is the turns in one period; the ${STATUS.fallback.label.toLowerCase()} share is drawn inside it in red. Hover for counts and median time.`}>
    {rows.length === 0 ? <p className="text-sm text-muted">No recorded turns in this range.</p> : <ActivityColumns rows={rows} format={(t) => format.format(t)} />}
  </Section>;
}

/** A report section: titled card with its explanation. */
function Section({ title, sub, children }: { title: string; sub?: string; children: React.ReactNode }) {
  return <Card><CardTitle title={title} sub={sub} /><CardBody>{children}</CardBody></Card>;
}

/** Rebuild the loop view of a stored turn, so the report draws the same flowchart as the Playground. */
function reportView(turn: Turn) {
  const loop: LoopRecord = turn.loop ?? {};
  const result: PlaygroundTurn = {
    ok: true, session_id: turn.session_id, reply: turn.reply, intent: turn.intent, stage: turn.stage,
    awaiting: loop.outcome?.awaiting ?? null, confidence: loop.route?.confidence ?? null,
    outbound: { id: turn.id, meta: { loop } },
    tool_runs: (loop.tools ?? []).map((x) => ({ tool: x.tool ?? undefined, ok: x.ok, error: x.error ?? undefined })),
  } as unknown as PlaygroundTurn;
  return viewTurn(result);
}

function TurnFlow({ turn }: { turn: Turn }) {
  const view = reportView(turn);
  return <Card data-anchor="reports/turn"><CardTitle title="Turn input and output" sub={`${turn.intent ? words(turn.intent) : 'No intent'}, ${turn.stage ?? 'unknown outcome'}${turn.loop?.mode ? `, ${turn.loop.mode} mode` : ''}, ${dateTime(turn.created_at)}`} />
    <CardBody className="space-y-4">
    <div className="grid gap-3 md:grid-cols-2 text-sm">
      <div className="rounded-lg border border-border bg-surface-2 p-3"><h3 className="mb-1 text-xs text-muted">Customer said</h3><p className="whitespace-pre-wrap">{turn.user_text || 'No input recorded.'}</p></div>
      <div className="rounded-lg border border-border bg-surface-2 p-3"><h3 className="mb-1 text-xs text-muted">Agent replied</h3><p className="whitespace-pre-wrap">{turn.reply || 'No reply recorded.'}</p></div>
    </div>
    <div className="grid gap-4 lg:grid-cols-[minmax(0,440px)_1fr]">
      <div><h3 className="mb-2 text-xs text-muted">Path through the agent loop</h3><FlowChart view={view} /></div>
      <div className="min-w-0"><h3 className="mb-2 text-xs text-muted">Stage by stage</h3><PipelinePanel view={view} /></div>
    </div>
    </CardBody>
  </Card>;
}

type ReportTab = 'live' | 'simulation' | 'scenarios';

export default function ReportsPage() {
  return <Suspense><Reports /></Suspense>;
}

function Reports() {
  const params = useSearchParams();
  const [tab, setTab] = useState<ReportTab>(() => {
    const t = params.get('tab');
    return t === 'simulation' || t === 'scenarios' ? t : 'live';
  });
  const [session, setSession] = useState(() => params.get('session') ?? '');
  function pick(t: ReportTab) {
    setTab(t);
    const u = new URL(window.location.href);
    if (t === 'live') u.searchParams.delete('tab'); else u.searchParams.set('tab', t);
    window.history.replaceState(null, '', u);
  }
  return (
    <Page>
      <PageHeader title="Reports and simulation" description="How the live agent is doing, mode simulations side by side, and scripted scenario runs." />
      <Tabs tabs={[{ key: 'live', label: 'Live agent' }, { key: 'simulation', label: 'Simulation' }, { key: 'scenarios', label: 'Scenarios' }]} value={tab} onChange={pick}>
        <div className="pt-4">
          {tab === 'live' && <LiveReports session={session} setSession={setSession} />}
          {tab === 'simulation' && <Simulation />}
          {tab === 'scenarios' && <ScenarioRuns key={params.get('run') ?? ''} initialRunId={params.get('run') ?? ''} />}
        </div>
      </Tabs>
    </Page>
  );
}

function LiveReports({ session, setSession }: { session: string; setSession: (s: string) => void }) {
  const [days, setDays] = useState(7);
  const [mode, setMode] = useState('');
  const [intent, setIntent] = useState('');
  const [selected, setSelected] = useState('');
  const [offset, setOffset] = useState(0);
  const query = new URLSearchParams({ days: String(days) });
  if (mode) query.set('mode', mode);
  if (intent) query.set('intent', intent);
  if (session) query.set('session_id', session);
  const range = query.toString();
  const overview = useQuery({
    queryKey: ['loop-reports', 'overview', days],
    queryFn: ({ signal }) => api<Summary>(`${endpoint}/summary?days=${days}`, { signal }),
  });
  const summary = useQuery({
    queryKey: ['loop-reports', 'summary', range],
    queryFn: ({ signal }) => api<Summary>(`${endpoint}/summary?${range}`, { signal }),
  });
  const turns = useQuery({
    queryKey: ['loop-reports', 'turns', range, offset],
    queryFn: ({ signal }) => api<{ turns: Turn[]; total: number }>(`${endpoint}/turns?${range}&limit=25&offset=${offset}`, { signal }),
  });
  const modeKeys = ['strict', 'open', 'training'] as const;
  const modeSummaries = useQuery({
    queryKey: ['loop-reports', 'modes', days, intent, session],
    queryFn: ({ signal }) => Promise.all(modeKeys.map((m) => {
      const q = new URLSearchParams(query); q.set('mode', m);
      return api<Summary>(`${endpoint}/summary?${q}`, { signal });
    })),
  });
  const laneTurns = useQuery({
    queryKey: ['loop-reports', 'lanes', range],
    queryFn: ({ signal }) => api<{ turns: Turn[]; total: number }>(`${endpoint}/turns?${range}&limit=300`, { signal }),
  });
  const modeStats: ModeStats[] = (modeSummaries.data ?? []).map((d, i) => ({
    mode: modeKeys[i], label: { strict: 'Strict', open: 'Open', training: 'Training' }[modeKeys[i]],
    turns: d.totals.turns, confidence: d.totals.avg_confidence ?? null, fallbackRate: d.totals.turns ? d.totals.fallback_rate : null,
    guardedRate: d.totals.turns ? d.totals.guarded_rate ?? null : null, medianMs: d.latency.find((x) => x.stage === 'total')?.p50 ?? null,
  }));
  const turn = turns.data?.turns.find(({ id }) => id === selected) ?? laneTurns.data?.turns.find(({ id }) => id === selected);
  const data = summary.data;

  function resetPage() {
    setOffset(0);
    setSelected('');
  }

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end gap-3 text-sm">
        <label className="space-y-1"><span className="block text-xs text-muted">Range</span>
          <Select className="w-auto" value={days} onChange={(event) => { setDays(Number(event.target.value)); setIntent(''); resetPage(); }}>
            <option value={1}>Last 24 hours</option><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option>
          </Select></label>
        <label className="space-y-1"><span className="block text-xs text-muted">Mode</span>
          <Select className="w-auto" value={mode} onChange={(event) => { setMode(event.target.value); resetPage(); }}>
            <option value="">All modes</option><option value="strict">Strict</option><option value="open">Open</option>
            <option value="training">Training</option><option value="guided">Guided SMS</option>
          </Select></label>
        <label className="space-y-1"><span className="block text-xs text-muted">Intent</span>
          <Select className="w-auto" value={intent} onChange={(event) => { setIntent(event.target.value); resetPage(); }}>
            <option value="">All intents</option>
            {overview.data?.intents.map(({ intent: name }) => <option key={name}>{name}</option>)}
          </Select></label>
        {session && <Button size="sm" variant="secondary" onClick={() => { setSession(''); resetPage(); }}>Clear session filter</Button>}
      </div>
      {summary.isPending && <Loading rows={4} />}
      {(summary.error || turns.error) && <LoadError what="the reports" error={summary.error || turns.error} onRetry={() => { void summary.refetch(); void turns.refetch(); }} />}
      {data && data.totals.turns === 0 && <Empty title="No turns in this range" description="Talk to the agent in Chat or the Playground, or widen the range." />}
      {data && data.totals.turns > 0 && <div className="mb-5 space-y-3">
        <Card><CardBody>
          <StatGrid>
            <Stat label="Turns" value={data.totals.turns} />
            <Stat label="Sessions" value={data.totals.sessions} />
            <Stat label="Fallback rate" value={pct(data.totals.fallback_rate)} tone={(data.totals.fallback_rate ?? 0) > 20 ? 'bad' : undefined} />
            <Stat label="Confirmations approved / asked" value={`${data.confirmation.approved} / ${data.confirmation.asked}`} />
          </StatGrid>
        </CardBody></Card>
        <Section title="Conversations" sub="Each row is a session and each block one turn, in order. Read across to see intent sequences and where conversations stalled. Select a block for its flowchart.">
          {laneTurns.data ? <IntentLanes turns={laneTurns.data.turns} selected={selected} onSelect={setSelected} onSession={(sid) => { setSession(sid); resetPage(); }} /> : <Loading rows={2} />}
        </Section>
        {turn && <TurnFlow key={turn.id} turn={turn} />}
        {!mode && <Section title="Modes compared" sub="The same metrics for Strict, Open and Training turns in this range. Strict should fall back rather than guess; Training trades confidence for variety.">
          {modeStats.length ? <ModeComparison stats={modeStats} /> : <Loading rows={2} />}
        </Section>}
        <ActivityTrend data={data} />
        <div className="grid gap-3 lg:grid-cols-2">
          <Section title="Intent patterns" sub="How often one intent followed another in the same session. Darker is more often.">
            <TransitionHeatmap rows={data.transitions ?? []} />
          </Section>
          <Section title="Intents handled" sub="Turns per intent; hover for fallbacks.">
            <HBars rows={data.intents.slice(0, 14).map(({ intent: label, turns: value, fallback }) => ({ label: words(label), value, note: `${label}: ${value} turns, ${fallback} fell back` }))} />
          </Section>
          <Section title="Where the time goes" sub="Median time per loop stage.">
            <HBars format={duration} rows={data.latency.flatMap(({ stage, p50 }) => stage === 'total' || p50 === null ? [] : [{ label: stage, value: p50 }])} />
          </Section>
          <Section title="Feedback" sub="Ratings from Chat and the Playground. Ratings re-rank the examples a turn used.">
            <HBars empty="No ratings yet." rows={[
              { label: 'Good', value: data.totals.rated_good, color: STATUS.answered.color },
              { label: 'Bad', value: data.totals.rated_bad, color: STATUS.fallback.color },
              { label: 'Corrected', value: data.totals.corrected, color: STATUS.asked.color },
            ].filter((r) => r.value > 0)} />
          </Section>
        </div>
      </div>}
      {turns.data && turns.data.total > 0 && <Card>
        <CardTitle title="All matching turns" sub={`${turns.data.total} turns. Select one for its flowchart.`} />
        <ul className="divide-y divide-border">
          {turns.data.turns.map((row) => <li key={row.id} className={`flex items-center gap-3 px-4 py-2 text-sm ${selected === row.id ? 'bg-surface-2' : ''}`}>
            <button type="button" aria-pressed={selected === row.id} className="min-w-0 flex-1 truncate text-left hover:text-brand-300" onClick={() => setSelected(row.id)}>
              {row.user_text || row.intent || 'View turn'}
            </button>
            <span className="shrink-0 text-[11px] text-muted font-mono">{row.intent ?? '—'}</span>
            <Button size="sm" variant="ghost" className="shrink-0" onClick={() => { setSession(row.session_id); resetPage(); }}>Session</Button>
          </li>)}
        </ul>
        <div className="flex items-center justify-between gap-4 px-4 py-2 border-t border-border text-xs text-muted">
          <Button size="sm" variant="secondary" disabled={offset === 0} onClick={() => { setOffset(offset - 25); setSelected(''); }}>Previous</Button>
          <span>{offset + 1}–{Math.min(offset + 25, turns.data.total)} of {turns.data.total}</span>
          <Button size="sm" variant="secondary" disabled={offset + 25 >= turns.data.total} onClick={() => { setOffset(offset + 25); setSelected(''); }}>Next</Button>
        </div>
      </Card>}
    </div>
  );
}
