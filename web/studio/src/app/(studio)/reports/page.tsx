'use client';

import { Suspense, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { Page, PageHeader } from '@/components/layout/Page';
import { Card, CardBody, CardTitle } from '@/components/ui/Card';
import { Stat, StatGrid } from '@/components/ui/Stat';
import { Loading } from '@/components/ui/State';
import { dateTime, duration, pct, words } from '@/lib/format';
import { api } from '@/lib/api/client';
import { Select } from '@/components/ui/Select';
import { Tabs } from '@/components/ui/Tabs';
import { FlowsTab, LoopTab, TrainingTab } from '@/components/reports/ReportTabs';
import { Button } from '@/components/ui/Button';
import { ActivityColumns, HBars, ModeComparison, STATUS, type ModeStats } from '@/components/reports/charts';
import { IntentLanes } from '@/components/reports/IntentLanes';
import { emptyRange, useReport } from '@/components/reports/useReport';
import { TurnFlow as FlowChart } from '@/components/playground/TurnFlow';
import { PipelinePanel } from '@/components/playground/PipelinePanel';
import { viewTurn } from '@/lib/pipeline';
import type { LoopRecord, PlaygroundTurn, StoredTurnView } from '@/lib/api/turns';
import { Badge, type BadgeTone } from '@/components/ui/Badge';
import { SessionTrace } from '@/components/reports/SessionTrace';
import { ToolCallDetail } from '@/components/models/ToolCallDetail';
import type { ToolStep } from '@/lib/api/studio';

type Summary = {
  totals: { turns: number; sessions: number; fallback_rate: number | null; guarded_rate?: number | null; avg_confidence?: number | null; rated_good: number; rated_bad: number; corrected: number };
  latency: { stage: string; p50: number | null }[];
  intents: { intent: string; turns: number; fallback: number }[];
  transitions: { from_intent: string; to_intent: string; turns: number }[];
  series: { bucket: number; turns: number; failures: number; p50_ms: number | null }[];
  range: { bucket_ms: number };
  confirmation: { asked: number; approved: number };
  channels?: { key: string; n: number }[];
};
type TurnToolCall = { id: string; tool: string; ok: boolean | null; error?: string | null; message?: string | null; args?: unknown; result?: unknown; steps?: ToolStep[] | null; duration_ms?: number | null };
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
const emptySummary = (days: number): Summary => ({
  totals: { turns: 0, sessions: 0, fallback_rate: null, guarded_rate: null, avg_confidence: null, rated_good: 0, rated_bad: 0, corrected: 0 },
  latency: [], intents: [], transitions: [], series: [], range: { bucket_ms: emptyRange(days).bucket_ms }, confirmation: { asked: 0, approved: 0 },
});
const NO_TURNS = { turns: [] as Turn[], total: 0 };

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

/** Channels whose Turns are customer conversations (api turns/turnRecord.js CUSTOMER_CHANNELS). */
const CHANNEL_LABEL: Record<string, string> = { sms: 'SMS', chat: 'Web chat (Studio Chat)', studio: 'Web chat', playground: 'Playground', simulation: 'Simulate', eval: 'Approval check replay', scenario: 'Scenario', none: 'No channel recorded' };
const RATING: Record<NonNullable<StoredTurnView['rating']>, { label: string; tone: BadgeTone }> = {
  good: { label: 'Rated good', tone: 'green' }, bad: { label: 'Rated bad', tone: 'red' }, correction: { label: 'Corrected', tone: 'yellow' },
};

/** What the Turn record says about one Turn: where it came from, whether reports count it, and what it did. */
function TurnFacts({ view }: { view: StoredTurnView }) {
  const status = STATUS[view.outcome];
  return <div className="space-y-2 text-sm">
    <div className="flex flex-wrap items-center gap-1.5">
      <Badge tone="slate">{view.channel ? CHANNEL_LABEL[view.channel] ?? words(view.channel) : 'No Channel recorded'}</Badge>
      {view.answer_mode && <Badge tone="brand">{words(view.answer_mode)} answer mode</Badge>}
      <Badge tone={view.outcome === 'fallback' ? 'red' : view.outcome === 'asked' ? 'yellow' : 'green'}>{status.label}{view.awaiting ? `: ${words(view.awaiting)}` : ''}</Badge>
      {view.rating && <Badge tone={RATING[view.rating].tone}>{RATING[view.rating].label}</Badge>}
      {view.total_ms != null && <Badge tone="slate">{duration(view.total_ms)}</Badge>}
      {!view.counted && <Badge tone="purple" title="Reports count only customer Channels and the newest reply of a rerun.">
        {view.superseded_by ? 'Replaced by a rerun, not counted' : 'Test Channel, not counted'}</Badge>}
    </div>
    {(view.tools.length > 0 || view.guards.length > 0) && <ul className="flex flex-wrap gap-1.5">
      {view.tools.map((t, i) => <li key={`${t.tool}-${i}`}><Badge tone={t.ok ? (t.write ? 'blue' : 'slate') : 'red'} title={t.error ?? undefined}>
        {t.tool}{t.write ? ', changes POS data' : ''}{t.ok ? '' : ', failed'}</Badge></li>)}
      {view.guards.map((g) => <li key={g}><Badge tone="yellow">Check: {words(g)}</Badge></li>)}
    </ul>}
  </div>;
}

function TurnFlow({ turn, onClose }: { turn: Turn; onClose: () => void }) {
  const view = reportView(turn);
  const stored = useQuery({
    queryKey: ['loop-reports', 'turn-view', turn.id],
    queryFn: ({ signal }) => api<{ turn: StoredTurnView; tool_calls?: TurnToolCall[] }>(`${endpoint}/turns/${encodeURIComponent(turn.id)}/view`, { signal }),
  });
  const facts = stored.data?.turn;
  const toolCalls = stored.data?.tool_calls ?? [];
  return <Card data-anchor="reports/turn"><CardTitle title="Turn input and output" sub={`${turn.intent ? words(turn.intent) : 'No intent'}, ${dateTime(turn.created_at)}`} actions={<Button size="sm" variant="ghost" onClick={onClose}>Close</Button>} />
    <CardBody className="space-y-4">
    {facts ? <TurnFacts view={facts} /> : stored.isError ? <p className="text-sm text-muted">The Turn record could not be loaded.</p> : <Loading rows={1} />}
    <div className="grid gap-3 md:grid-cols-2 text-sm">
      <div className="rounded-lg border border-border bg-surface-2 p-3"><h3 className="mb-1 text-xs text-muted">Customer said</h3><p className="whitespace-pre-wrap">{facts?.user_text ?? turn.user_text ?? 'No input recorded.'}</p></div>
      <div className="rounded-lg border border-border bg-surface-2 p-3"><h3 className="mb-1 text-xs text-muted">Agent replied</h3><p className="whitespace-pre-wrap">{facts?.reply ?? (turn.reply || 'No reply recorded.')}</p></div>
    </div>
    <div className="grid gap-4 lg:grid-cols-[minmax(0,440px)_1fr]">
      <div><h3 className="mb-2 text-xs text-muted">Path through the agent loop</h3><FlowChart view={view} /></div>
      <div className="min-w-0"><h3 className="mb-2 text-xs text-muted">Stage by stage</h3><PipelinePanel view={view} /></div>
    </div>
    {toolCalls.length > 0 && <div className="space-y-3">
      <h3 className="text-xs text-muted">Tool calls in this turn: input, process and output</h3>
      {toolCalls.map((c) => <div key={c.id} className="rounded-lg border border-border p-3 space-y-2">
        <div className="flex flex-wrap items-center gap-2 text-xs"><span className="font-mono">{c.tool}</span>
          <Badge tone={c.ok === false ? 'red' : 'green'}>{c.ok === false ? 'failed' : 'ok'}</Badge>
          {c.duration_ms != null && <span className="text-muted">{duration(c.duration_ms)}</span>}</div>
        <ToolCallDetail args={c.args} steps={c.steps} message={c.message} data={c.result} error={c.error} ok={c.ok ?? undefined} />
      </div>)}
    </div>}
    </CardBody>
  </Card>;
}

/** The matching turns as a CSV file (the API sends text/csv; api() returns non-JSON as text). */
async function downloadCsv(range: string) {
  const csv = await api<string>(`${endpoint}/export.csv?${range}`, { headers: { accept: 'text/csv' } });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = `agent-turns-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

/** Scrolls a newly opened drill-down into view; stable, so it runs only when the element mounts. */
const revealOnMount = (el: HTMLElement | null) => { el?.scrollIntoView({ behavior: 'smooth', block: 'start' }); };

export default function ReportsPage() {
  return <Suspense><Reports /></Suspense>;
}

type TabKey = 'overview' | 'training' | 'flows' | 'loop' | 'turns';
const TABS: { key: TabKey; label: string }[] = [
  { key: 'overview', label: 'Overview' },
  { key: 'training', label: 'Training' },
  { key: 'flows', label: 'Intent flows' },
  { key: 'loop', label: 'Agent loop' },
  { key: 'turns', label: 'Turn log' },
];

// Simulations moved to Review › Simulate; old ?tab=simulation links land on the overview.
function Reports() {
  const params = useSearchParams();
  const router = useRouter();
  const initial = params.get('tab') as TabKey | null;
  const [tab, setTabState] = useState<TabKey>(TABS.some((t) => t.key === initial) ? initial! : 'overview');
  const [session, setSession] = useState(() => params.get('session') ?? '');
  function setTab(next: TabKey) {
    setTabState(next);
    const q = new URLSearchParams(params.toString());
    q.set('tab', next);
    router.replace(`?${q}`, { scroll: false });
  }
  return (
    <Page>
      <PageHeader title="Reports" description="How the agent is doing and what to train next: feedback and memory, the paths conversations take, and what each stage of the agent loop did." />
      <LiveReports tab={tab} setTab={setTab} session={session} setSession={setSession} />
    </Page>
  );
}

function LiveReports({ tab, setTab, session, setSession }: { tab: TabKey; setTab: (t: TabKey) => void; session: string; setSession: (s: string) => void }) {
  const [days, setDays] = useState(7);
  const [channel, setChannel] = useState('customer');
  const [mode, setMode] = useState('');
  const [intent, setIntent] = useState('');
  const [selected, setSelected] = useState('');
  const [offset, setOffset] = useState(0);
  // Minutes east of UTC: the API buckets days and hours on this browser's clock.
  const tz = String(-new Date().getTimezoneOffset());
  const query = new URLSearchParams({ days: String(days), channel, tz });
  if (mode) query.set('mode', mode);
  if (intent) query.set('intent', intent);
  if (session) query.set('session_id', session);
  const range = query.toString();
  const overview = useReport<Summary>(['loop-reports', 'overview', days, channel, tz], `${endpoint}/summary?days=${days}&channel=${channel}&tz=${tz}`, emptySummary(days));
  const summary = useReport<Summary>(['loop-reports', 'summary', range], `${endpoint}/summary?${range}`, emptySummary(days));
  const turns = useReport(['loop-reports', 'turns', range, offset], `${endpoint}/turns?${range}&limit=25&offset=${offset}`, NO_TURNS,
    tab === 'turns' || Boolean(selected));
  const modeKeys = ['strict', 'open', 'training'] as const;
  const modeSummaries = useQuery({
    queryKey: ['loop-reports', 'modes', days, channel, intent, session],
    queryFn: ({ signal }) => Promise.all(modeKeys.map((m) => {
      const q = new URLSearchParams(query); q.set('mode', m);
      return api<Summary>(`${endpoint}/summary?${q}`, { signal });
    })),
    enabled: tab === 'overview' && !mode,
    retry: 2,
    refetchInterval: (q) => (q.state.status === 'error' ? 20_000 : false),
  });
  const laneTurns = useReport(['loop-reports', 'lanes', range], `${endpoint}/turns?${range}&limit=300`, NO_TURNS, tab === 'flows' || Boolean(selected));
  const single = useQuery({
    queryKey: ['loop-reports', 'turn', selected],
    queryFn: ({ signal }) => api<{ turn: Turn }>(`${endpoint}/turns/${encodeURIComponent(selected)}`, { signal }),
    enabled: Boolean(selected) && !turns.data.turns.some(({ id }) => id === selected) && !laneTurns.data.turns.some(({ id }) => id === selected),
    retry: 1,
  });
  const modeStats: ModeStats[] = (modeSummaries.data ?? (modeSummaries.isError ? modeKeys.map(() => emptySummary(days)) : [])).map((d, i) => ({
    mode: modeKeys[i], label: { strict: 'Strict', open: 'Open', training: 'Training' }[modeKeys[i]],
    turns: d.totals.turns, confidence: d.totals.avg_confidence ?? null, fallbackRate: d.totals.turns ? d.totals.fallback_rate : null,
    guardedRate: d.totals.turns ? d.totals.guarded_rate ?? null : null, medianMs: d.latency.find((x) => x.stage === 'total')?.p50 ?? null,
  }));
  const turn = turns.data.turns.find(({ id }) => id === selected) ?? laneTurns.data.turns.find(({ id }) => id === selected) ?? single.data?.turn;
  const data = summary.data;

  function resetPage() {
    setOffset(0);
    setSelected('');
  }
  const filterIntent = (name: string) => { setIntent(name); resetPage(); };
  const lanes = !laneTurns.loading
    ? <IntentLanes turns={laneTurns.data.turns} selected={selected} onSelect={setSelected} onSession={(sid) => { setSession(sid); resetPage(); }} />
    : <Loading rows={2} />;

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end gap-3 text-sm">
        <label className="space-y-1"><span className="block text-xs text-muted">Range</span>
          <Select className="w-auto" value={days} onChange={(event) => { setDays(Number(event.target.value)); setIntent(''); resetPage(); }}>
            <option value={1}>Last 24 hours</option><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option><option value={90}>Last 90 days</option>
          </Select></label>
        <label className="space-y-1"><span className="block text-xs text-muted">Conversations</span>
          <Select className="w-auto" value={channel} onChange={(event) => { setChannel(event.target.value); setIntent(''); resetPage(); }}>
            <option value="customer">Customer chats only</option><option value="chats">Customer chats and Playground</option>
            <option value="playground">Playground only</option><option value="tests">Tests (Playground, Simulate, replays)</option>
            <option value="all">Everything</option>
          </Select></label>
        <label className="space-y-1"><span className="block text-xs text-muted">Mode</span>
          <Select className="w-auto" value={mode} onChange={(event) => { setMode(event.target.value); resetPage(); }}>
            <option value="">All modes</option><option value="strict">Strict</option><option value="open">Open</option>
            <option value="training">Training</option><option value="guided">Guided SMS</option>
          </Select></label>
        <label className="space-y-1"><span className="block text-xs text-muted">Intent</span>
          <Select className="w-auto" value={intent} onChange={(event) => filterIntent(event.target.value)}>
            <option value="">All intents</option>
            {overview.data.intents.map(({ intent: name }) => <option key={name} value={name}>{words(name)}</option>)}
          </Select></label>
        {intent && <Button size="sm" variant="secondary" onClick={() => filterIntent('')}>Clear intent: {words(intent)}</Button>}
        {session && <Button size="sm" variant="secondary" onClick={() => { setSession(''); resetPage(); }}>Clear session filter</Button>}
        {session && !session.startsWith('sess_sim_') && <a className="text-xs underline text-muted" href={`/review?tab=simulate&session=${encodeURIComponent(session)}`}>Replay in Review › Simulate</a>}
        <Button size="sm" variant="secondary" className="ml-auto" onClick={() => void downloadCsv(range)}>Download turns as CSV</Button>
      </div>
      {!summary.loading && data.totals.turns === 0 && (
        <p className="mb-3 text-sm text-muted">No turns in this range yet. Talk to the agent in Chat or the Playground, widen the range, or pick Everything under Conversations; the reports fill in as it answers.</p>
      )}
      <Card className="overflow-hidden">
        <Tabs tabs={TABS} value={tab} onChange={(t) => { setTab(t); }}>
          <div className="space-y-3 p-3">
            {session && <div key={session} className="scroll-mt-4"><SessionTrace sessionId={session} onTurn={setSelected} onClose={() => { setSession(''); resetPage(); }} /></div>}
            {turn && <div key={turn.id} className="scroll-mt-4" ref={revealOnMount}><TurnFlow turn={turn} onClose={() => setSelected('')} /></div>}
            {tab === 'overview' && (summary.loading ? <Loading rows={4} /> : <OverviewTab data={data} modeStats={mode ? null : modeStats} />)}
            {tab === 'training' && <TrainingTab query={range}
              onTrace={(name) => { filterIntent(name); setTab('flows'); }}
              onTurns={(name) => { filterIntent(name); setTab('turns'); }} />}
            {tab === 'flows' && <FlowsTab query={range} transitions={data.transitions ?? []} lanes={lanes}
              onIntent={filterIntent} onSession={(sid) => { setSession(sid); resetPage(); }} />}
            {tab === 'loop' && <LoopTab query={range} latency={data.latency} turns={data.totals.turns} onTurn={setSelected} />}
            {tab === 'turns' && <TurnLog turns={turns.loading ? undefined : turns.data} offset={offset} selected={selected}
              onSelect={setSelected} onSession={(sid) => { setSession(sid); resetPage(); }}
              onPage={(o) => { setOffset(o); setSelected(''); }} />}
          </div>
        </Tabs>
      </Card>
    </div>
  );
}

function OverviewTab({ data, modeStats }: { data: Summary; modeStats: ModeStats[] | null }) {
  return (
    <div className="space-y-3">
      <Card><CardBody>
        <StatGrid>
          <Stat label="Turns" value={data.totals.turns} hint={`${data.totals.sessions} sessions`} />
          <Stat label="Average intent confidence" value={data.totals.avg_confidence?.toFixed(2) ?? '—'} />
          <Stat label="Fallback rate" value={pct(data.totals.fallback_rate)} tone={(data.totals.fallback_rate ?? 0) > 20 ? 'bad' : undefined} hint="turns with no grounded answer" />
          <Stat label="Confirmations approved / asked" value={`${data.confirmation.approved} / ${data.confirmation.asked}`} hint="POS writes the customer said yes to" />
        </StatGrid>
      </CardBody></Card>
      {modeStats && <Section title="Modes compared" sub="The same metrics for Strict, Open and Training turns in this range. Strict should fall back rather than guess; Training trades confidence for variety.">
        {modeStats.length ? <ModeComparison stats={modeStats} /> : <Loading rows={2} />}
      </Section>}
      <ActivityTrend data={data} />
      <div className="grid gap-3 lg:grid-cols-2">
        <Section title="Intents handled" sub="Turns per intent; hover for fallbacks.">
          <HBars rows={data.intents.slice(0, 14).map(({ intent: label, turns: value, fallback }) => ({ label: words(label), value, note: `${label}: ${value} turns, ${fallback} fell back` }))} />
        </Section>
        <Section title="Where turns came from" sub="Turns per channel in this selection: customer chats, the Playground, simulations and replays.">
          <HBars empty="No turns." rows={(data.channels ?? []).map(({ key, n }) => ({ label: CHANNEL_LABEL[key] ?? words(key), value: n }))} />
        </Section>
        <Section title="Feedback" sub="Ratings from Chat and the Playground. Ratings re-weight the examples, facts and phrasings a turn used.">
          <HBars empty="No ratings yet." rows={[
            { label: `${STATUS.answered.icon} Good`, value: data.totals.rated_good, color: STATUS.answered.color },
            { label: `${STATUS.fallback.icon} Bad`, value: data.totals.rated_bad, color: STATUS.fallback.color },
            { label: `${STATUS.asked.icon} Corrected`, value: data.totals.corrected, color: STATUS.asked.color },
          ].filter((r) => r.value > 0)} />
        </Section>
      </div>
    </div>
  );
}

function TurnLog({ turns, offset, selected, onSelect, onSession, onPage }: {
  turns: { turns: Turn[]; total: number } | undefined;
  offset: number;
  selected: string;
  onSelect: (id: string) => void;
  onSession: (sid: string) => void;
  onPage: (offset: number) => void;
}) {
  if (!turns) return <Loading rows={4} />;
  if (!turns.total) return <p className="text-sm text-muted">No turns match these filters.</p>;
  const outcome = (t: Turn) => (t.stage === 'fallback' || t.stage === 'handoff' ? 'fallback' : t.loop?.outcome?.awaiting ? 'asked' : 'answered') as keyof typeof STATUS;
  return (
    <Card>
      <CardTitle title="Turn log" sub={`${turns.total} turns, newest first. Each line is one turn of the agent loop; select it for its flowchart and stage-by-stage log.`} />
      <ul className="divide-y divide-border">
        {turns.turns.map((row) => {
          const o = outcome(row);
          const loop = row.loop;
          return (
            <li key={row.id} className={`grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 px-4 py-2 text-sm ${selected === row.id ? 'bg-surface-2' : ''}`}>
              <span className="w-4 text-center text-xs" style={{ color: STATUS[o].color }} title={STATUS[o].label} aria-label={STATUS[o].label}>{STATUS[o].icon}</span>
              <button type="button" aria-pressed={selected === row.id} className="min-w-0 text-left hover:text-brand-300" onClick={() => onSelect(row.id)}>
                <span className="block truncate">{row.user_text || row.intent || 'View turn'}</span>
                <span className="block truncate text-[11px] text-muted">
                  {words(row.intent) || 'no intent'}{loop?.route?.confidence != null ? ` at ${Number(loop.route.confidence).toFixed(2)}` : ''}
                  {loop?.mode ? `, ${loop.mode}` : ''}
                  {loop?.tools?.length ? `, tools ${loop.tools.map((t) => `${t.tool}${t.ok ? '' : ' failed'}`).join(', ')}` : ''}
                  {loop?.timings?.total != null ? `, ${duration(loop.timings.total)}` : ''}
                  {`, ${dateTime(row.created_at)}`}
                </span>
              </button>
              <Button size="sm" variant="ghost" className="shrink-0" onClick={() => onSession(row.session_id)}>Session</Button>
            </li>
          );
        })}
      </ul>
      <div className="flex items-center justify-between gap-4 px-4 py-2 border-t border-border text-xs text-muted">
        <Button size="sm" variant="secondary" disabled={offset === 0} onClick={() => onPage(offset - 25)}>Previous</Button>
        <span>{offset + 1}–{Math.min(offset + 25, turns.total)} of {turns.total}</span>
        <Button size="sm" variant="secondary" disabled={offset + 25 >= turns.total} onClick={() => onPage(offset + 25)}>Next</Button>
      </div>
    </Card>
  );
}
