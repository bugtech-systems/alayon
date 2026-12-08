'use client';

import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { Page, PageHeader } from '@/components/layout/Page';
import { Card } from '@/components/ui/Card';
import { api } from '@/lib/api/client';
import { Tabs } from '@/components/ui/Tabs';
import { Select } from '@/components/ui/Select';
import { Button } from '@/components/ui/Button';
import { Simulation } from '@/components/reports/Simulation';

type Summary = {
  totals: { turns: number; sessions: number; fallback_rate: number | null; rated_good: number; rated_bad: number; corrected: number };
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
  loop: {
    mode?: string | null;
    timings?: Record<string, number | null>;
    route?: unknown;
    retrieval?: unknown;
    memory?: unknown;
    tools?: unknown;
    confirmation?: unknown;
    guards?: unknown;
    outcome?: unknown;
    price_check?: unknown;
  } | null;
};
type ScenarioRun = {
  id: string;
  label: string | null;
  started_at: number;
  status: string;
  summary?: { passed?: number; failed?: number; errors?: number; skipped?: number };
};

const endpoint = '/analytics/loop';

function Bars({ title, unit, rows }: { title: string; unit: string; rows: { label: string; value: number }[] }) {
  const scale = Math.max(1, ...rows.map(({ value }) => value));
  return (
    <Card className="space-y-3 p-4">
      <h2 className="font-semibold">{title}</h2>
      {rows.length === 0 && <p className="text-sm text-muted">No recorded data.</p>}
      {rows.map(({ label, value }) => (
        <div key={label}>
          <div className="flex justify-between gap-3 text-sm"><span>{label}</span><span>{value} {unit}</span></div>
          <div className="mt-1 h-2 rounded bg-current/10" aria-hidden="true">
            <div className="h-full rounded bg-brand-500" style={{ width: `${(value / scale) * 100}%` }} />
          </div>
        </div>
      ))}
    </Card>
  );
}

function ActivityTrend({ data }: { data: Summary }) {
  const rows = data.series ?? [];
  const max = Math.max(1, ...rows.map(({ turns }) => turns));
  const format = new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric',
    ...(data.range.bucket_ms < 86_400_000 ? { hour: 'numeric' } : {}),
    timeZone: 'UTC',
  });
  return <Card className="space-y-3 p-4">
    <h2 className="font-semibold">Turn activity over time</h2>
    <p className="text-sm text-muted">Failures include fallbacks and fatal errors. Times are shown in UTC.</p>
    {rows.length === 0 ? <p className="text-sm text-muted">No recorded turns in this range.</p> : (
      <div className="overflow-x-auto">
        <table className="w-full min-w-96 text-left text-sm">
          <thead><tr><th scope="col">Period</th><th scope="col">Turns and failures</th><th scope="col">Median latency</th></tr></thead>
          <tbody>{rows.map(({ bucket, turns, failures, p50_ms }) => <tr key={bucket} className="border-t border-current/10">
            <th scope="row" className="py-2 pr-3 font-medium">{format.format(bucket)}</th>
            <td className="w-1/2 py-2 pr-4">
              <div className="relative h-2 rounded bg-current/10" aria-hidden="true">
                <div className="absolute h-full rounded bg-brand-500" style={{ width: `${(turns / max) * 100}%` }} />
                <div className="absolute h-full rounded bg-danger" style={{ width: `${(failures / max) * 100}%` }} />
              </div>
              <span>{turns} turns, {failures} failures</span>
            </td>
            <td>{p50_ms === null ? '—' : `${(p50_ms / 1000).toFixed(1)} s`}</td>
          </tr>)}</tbody>
        </table>
      </div>
    )}
  </Card>;
}

function TurnFlow({ turn }: { turn: Turn }) {
  const [selected, setSelected] = useState(0);
  const loop = turn.loop;
  const steps = [
    { label: 'Input', text: turn.user_text ?? 'No input recorded.' },
    { label: 'Retrieve', time: loop?.timings?.retrieve, details: loop?.retrieval },
    { label: 'Plan', time: loop?.timings?.classify, details: loop?.route },
    { label: 'Clarify or confirm', details: loop?.confirmation },
    { label: 'Process', time: loop?.timings?.agent, details: loop?.tools },
    { label: 'Review', time: loop?.timings?.compose, details: loop ? { memory: loop.memory, guards: loop.guards, priceCheck: loop.price_check } : undefined },
    { label: 'Output', text: turn.reply, details: loop?.outcome },
  ];
  const step = steps[selected];
  return <Card className="mt-4 space-y-3 p-4">
    <h2 className="font-semibold">Turn flow</h2>
    <p className="text-sm text-muted">{turn.intent ?? 'No intent'} · {turn.stage ?? 'Unknown outcome'}{loop?.mode && ` · ${loop.mode}`}</p>
    <ol className="flex flex-wrap items-center gap-2" aria-label="Recorded turn stages">
      {steps.map(({ label, time }, index) => <li key={label} className="flex items-center gap-2">
        {index > 0 && <span aria-hidden="true" className="text-muted">→</span>}
        <button type="button" aria-pressed={selected === index} onClick={() => setSelected(index)}
          className="rounded border border-current/20 px-3 py-2 text-sm aria-pressed:border-brand-500">
          {label}{time != null && <span className="ml-2 text-xs text-muted">{time} ms</span>}
        </button>
      </li>)}
    </ol>
    <div className="rounded border border-current/10 p-3 text-sm" aria-live="polite">
      <h3 className="mb-2 font-medium">{step.label}</h3>
      {step.text != null && <p className="whitespace-pre-wrap">{step.text}</p>}
      {step.details != null && <pre className="mt-2 overflow-auto text-xs">{JSON.stringify(step.details, null, 2)}</pre>}
      {step.text == null && step.details == null && <p className="text-muted">No details recorded for this stage.</p>}
    </div>
  </Card>;
}

function ScenarioOutcomes() {
  const history = useQuery({
    queryKey: ['scenarios', 'history'],
    queryFn: ({ signal }) => api<{ runs: ScenarioRun[] }>('/scenarios/runs', { signal }),
    refetchInterval: (query) => query.state.data?.runs.some(({ status }) => status === 'running') ? 4000 : false,
  });
  const runs = history.data?.runs ?? [];
  const outcomes = [
    { label: 'Passed', key: 'passed' },
    { label: 'Failed', key: 'failed' },
    { label: 'Errors', key: 'errors' },
    { label: 'Skipped', key: 'skipped' },
  ] as const;
  return <section className="space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="font-semibold">Scenario outcomes</h2><Link className="text-sm underline" href="/scenarios">Run a scenario</Link></div>
    <p className="text-sm text-muted">Latest 20 runs for this store. Open a run to inspect its conversation and goal checks.</p>
    {history.isPending && <p role="status">Loading scenario outcomes…</p>}
    {history.error && <p role="alert">{history.error.message}</p>}
    {history.isSuccess && runs.length === 0 && <p className="text-sm text-muted">No scenario runs recorded.</p>}
    {runs.length > 0 && <div className="grid gap-3 lg:grid-cols-2">
      <Bars title="Recorded scenario results" unit="scenarios" rows={outcomes.map(({ label, key }) => ({
        label, value: runs.reduce((sum, run) => sum + (run.summary?.[key] ?? 0), 0),
      }))} />
      <Card className="p-4">
        <h3 className="mb-2 font-semibold">Recent runs</h3>
        <ul className="divide-y text-sm">{runs.map((run) => <li key={run.id} className="flex justify-between gap-3 py-2">
          <Link className="underline" href={`/scenarios?run=${encodeURIComponent(run.id)}`}>
            {run.label || new Date(run.started_at).toLocaleString()}
          </Link>
          <span className="text-muted">{run.status}</span>
        </li>)}</ul>
      </Card>
    </div>}
  </section>;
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
      <PageHeader title="Reports and simulation" description="How the live agent is doing, side-by-side mode simulations, and scenario outcomes." />
      <Tabs tabs={[{ key: 'live', label: 'Live agent' }, { key: 'simulation', label: 'Simulation' }, { key: 'scenarios', label: 'Scenario outcomes' }]} value={tab} onChange={pick}>
        <div className="pt-4">
          {tab === 'live' && <LiveReports session={session} setSession={setSession} />}
          {tab === 'simulation' && <Simulation />}
          {tab === 'scenarios' && <ScenarioOutcomes />}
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
  const turn = turns.data?.turns.find(({ id }) => id === selected);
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
      {(summary.isPending || turns.isPending) && <p role="status">Loading reports…</p>}
      {(summary.error || turns.error || overview.error) && <p role="alert">{(summary.error || turns.error || overview.error)?.message}</p>}
      {data && <div className="mb-5 space-y-3">
        <Card className="p-4">
          <dl className="grid grid-cols-2 gap-4 text-sm lg:grid-cols-4">
            <div><dt className="text-xs text-muted">Turns</dt><dd className="text-2xl font-semibold">{data.totals.turns}</dd></div>
            <div><dt className="text-xs text-muted">Sessions</dt><dd className="text-2xl font-semibold">{data.totals.sessions}</dd></div>
            <div><dt className="text-xs text-muted">Fallback rate</dt><dd className="text-2xl font-semibold">{data.totals.fallback_rate === null ? '—' : `${data.totals.fallback_rate}%`}</dd></div>
            <div><dt className="text-xs text-muted">Confirmations approved / asked</dt><dd className="text-2xl font-semibold">{data.confirmation.approved} / {data.confirmation.asked}</dd></div>
          </dl>
        </Card>
        <ActivityTrend data={data} />
        <div className="grid gap-3 lg:grid-cols-2">
          <Bars title="Median stage time" unit="ms" rows={data.latency.flatMap(({ stage, p50 }) => stage === 'total' || p50 === null ? [] : [{ label: stage, value: p50 }])} />
          <Bars title="Intent distribution" unit="turns" rows={data.intents.map(({ intent: label, turns: value }) => ({ label, value }))} />
          <Bars title="Turn feedback" unit="turns" rows={[
            { label: 'Good', value: data.totals.rated_good },
            { label: 'Bad', value: data.totals.rated_bad },
            { label: 'Corrected', value: data.totals.corrected },
          ]} />
          <Bars title="Intent transitions between consecutive turns" unit="turns" rows={(data.transitions ?? []).map((row) => ({
            label: `${row.from_intent} → ${row.to_intent}`, value: row.turns,
          }))} />
        </div>
      </div>}
      {turns.data && <Card className="space-y-3 p-4">
        <h2 className="font-semibold">Turn history</h2>
        {turns.data.total === 0 && <p className="text-sm text-muted">No recorded turns match these filters.</p>}
        <ul className="divide-y">
          {turns.data.turns.map((row) => <li key={row.id} className="flex items-start justify-between gap-4 py-2 text-sm">
            <button type="button" aria-pressed={selected === row.id} className="min-w-0 text-left underline" onClick={() => setSelected(row.id)}>
              {row.user_text || row.intent || 'View turn'}
            </button>
            <button type="button" className="shrink-0 underline" onClick={() => { setSession(row.session_id); resetPage(); }}>View session</button>
          </li>)}
        </ul>
        <div className="flex gap-4 text-sm">
          <button type="button" disabled={offset === 0} onClick={() => { setOffset(offset - 25); setSelected(''); }}>Previous</button>
          <span>{turns.data.total} matching turns</span>
          <button type="button" disabled={offset + 25 >= turns.data.total} onClick={() => { setOffset(offset + 25); setSelected(''); }}>Next</button>
        </div>
      </Card>}
      {turn && <TurnFlow key={turn.id} turn={turn} />}
    </div>
  );
}
