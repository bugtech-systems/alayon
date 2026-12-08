'use client';
import Link from 'next/link';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Page, PageHeader } from '@/components/layout/Page';
import { Card } from '@/components/ui/Card';
import { api } from '@/lib/api/client';
import { useAuth } from '@/lib/auth/AuthProvider';

type Scenario = { id: string; title: string; category: string; description: string | null; writes: boolean; turns: string[]; verify: string[] };
type Check = { name: string; pass: boolean; detail?: string };
type Result = {
  id: string; title: string; status: string; reason?: string; error?: string; verify: Check[];
  turns: { n: number; user: string; reply: string; intent: string; stage: string; ms: number; checks: Check[] }[];
};
type Run = {
  id: string; label: string | null; status: string; error?: string; started_at: number;
  summary?: { done?: number; of?: number; passed?: number; failed?: number; skipped?: number; errors?: number };
  results?: Result[];
};

function Checks({ checks }: { checks: Check[] }) {
  return <ul className="text-sm">{checks.map((check, index) => (
    <li key={index}>{check.pass ? 'Pass' : 'Fail'} · {check.name}{check.detail && ` · ${check.detail}`}</li>
  ))}</ul>;
}

export function ScenarioRuns({ initialRunId }: { initialRunId: string }) {
  const { session } = useAuth();
  const client = useQueryClient();
  const [scenarioId, setScenarioId] = useState('');
  const [runId, setRunId] = useState(initialRunId);
  const [confirmed, setConfirmed] = useState(false);
  const role = session?.user.role;
  const canRun = role === 'owner' || role === 'manager' || role === 'trainer';
  const catalog = useQuery({
    queryKey: ['scenarios', 'catalog'],
    queryFn: ({ signal }) => api<{ scenarios: Scenario[] }>('/scenarios', { signal }),
  });
  const history = useQuery({
    queryKey: ['scenarios', 'history'],
    queryFn: ({ signal }) => api<{ runs: Run[] }>('/scenarios/runs', { signal }),
    refetchInterval: (query) => query.state.data?.runs.some(({ status }) => status === 'running') ? 4000 : false,
  });
  const detail = useQuery({
    queryKey: ['scenarios', 'run', runId],
    queryFn: ({ signal }) => api<{ run: Run }>(`/scenarios/runs/${encodeURIComponent(runId)}`, { signal }),
    enabled: Boolean(runId),
    refetchInterval: (query) => query.state.data?.run.status === 'running' ? 2000 : false,
  });
  const launch = useMutation({
    mutationFn: (id: string) => api<{ run_id: string }>('/scenarios/run', { method: 'POST', body: { ids: [id] } }),
    onSuccess: ({ run_id }) => {
      setRunId(run_id);
      setConfirmed(false);
      void client.invalidateQueries({ queryKey: ['scenarios', 'history'] });
    },
  });
  const download = useMutation({
    mutationFn: async (id: string) => {
      const report = await api<string>(`/scenarios/runs/${encodeURIComponent(id)}/report.md`, {
        headers: { accept: 'text/markdown' },
      });
      const url = URL.createObjectURL(new Blob([report], { type: 'text/markdown;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `scenario-report-${id}.md`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  });
  const scenario = catalog.data?.scenarios.find(({ id }) => id === scenarioId);
  const run = detail.data?.run;
  const error = catalog.error || history.error || detail.error || launch.error;

  return (
    <Page>
      <PageHeader title="Scenarios" description="Run a scripted conversation and review the agent’s replies and goal checks." actions={<Link className="rounded-lg border border-border px-3 py-2 text-sm hover:border-brand-400" href="/reports?tab=simulation">Compare AI modes</Link>} />
      {error && <p role="alert" className="mb-4 text-sm">{error.message}</p>}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="space-y-3 p-4">
          <h2 className="font-semibold">Choose a scenario</h2>
          <select aria-label="Scenario" value={scenarioId} disabled={launch.isPending} onChange={(event) => {
            setScenarioId(event.target.value);
            setConfirmed(false);
            launch.reset();
          }}>
            <option value="">{catalog.isPending ? 'Loading scenarios…' : 'Select a scenario'}</option>
            {catalog.data?.scenarios.map(({ id, title, category }) => <option key={id} value={id}>{category} · {title}</option>)}
          </select>
          {scenario && <>
            <p className="text-sm">{scenario.description}</p>
            <h3 className="text-sm font-medium">Sample conversation</h3>
            <ol className="list-decimal space-y-1 pl-5 text-sm">{scenario.turns.map((prompt, index) => <li key={index}>{prompt}</li>)}</ol>
            {scenario.verify.length > 0 && <>
              <h3 className="text-sm font-medium">Goal checks</h3>
              <ul className="list-disc pl-5 text-sm">{scenario.verify.map((check, index) => <li key={index}>{check.replaceAll('_', ' ')}</li>)}</ul>
            </>}
            {canRun && <>
              <label className="flex gap-2 text-sm">
                <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
                {scenario.writes ? 'I confirm this run can create or update records in the current POS store.' : 'I confirm this run will use the current POS store.'}
              </label>
              <button type="button" className="rounded bg-brand-500 px-3 py-2 text-sm text-white disabled:opacity-50"
                disabled={!confirmed || launch.isPending || history.data?.runs.some(({ status }) => status === 'running')}
                onClick={() => launch.mutate(scenario.id)}>
                {launch.isPending ? 'Starting…' : 'Run scenario'}
              </button>
            </>}
          </>}
        </Card>
        <Card className="space-y-3 p-4">
          <h2 className="font-semibold">Recent runs</h2>
          {history.isPending && <p role="status">Loading runs…</p>}
          {history.data?.runs.length === 0 && <p className="text-sm text-muted">No runs recorded for this store.</p>}
          <ul className="space-y-2 text-sm">{history.data?.runs.map((item) => (
            <li key={item.id}><button type="button" aria-pressed={item.id === runId} className="text-left underline" onClick={() => setRunId(item.id)}>
              {item.label || new Date(item.started_at).toLocaleString()} · {item.status}
            </button></li>
          ))}</ul>
        </Card>
      </div>
      {runId && detail.isPending && <p className="mt-4" role="status">Loading run…</p>}
      {run && <Card className="mt-4 space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">Run details</h2>
          <button type="button" className="rounded border border-current/20 px-3 py-2 text-sm disabled:opacity-50"
            disabled={download.isPending} onClick={() => download.mutate(run.id)}>
            {download.isPending ? 'Preparing report…' : 'Download Markdown report'}
          </button>
        </div>
        {download.error && download.variables === run.id && <p role="alert" className="text-sm">{download.error.message}</p>}
        <p role="status" className="text-sm">{run.status}{run.summary?.of != null && ` · ${run.summary.done ?? 0} of ${run.summary.of} completed`}</p>
        {run.error && <p role="alert">{run.error}</p>}
        {run.results?.map((result) => (
          <details key={result.id} open className="rounded border border-current/10 p-3">
            <summary className="font-medium">{result.title} · {result.status}</summary>
            {(result.error || result.reason) && <p className="mt-2 text-sm">{result.error || result.reason}</p>}
            <ol className="space-y-3">{result.turns.map((turn) => <li key={turn.n} className="mt-3 border-t border-current/10 pt-3">
              <p className="text-sm font-medium">{turn.n}. {turn.user}</p>
              <p className="whitespace-pre-wrap text-sm">{turn.reply}</p>
              <p className="text-xs text-muted">{turn.intent} · {turn.stage} · {turn.ms} ms</p>
              <Checks checks={turn.checks} />
            </li>)}</ol>
            {result.verify.length > 0 && <div className="mt-3"><h3 className="text-sm font-medium">Goal checks</h3><Checks checks={result.verify} /></div>}
          </details>
        ))}
      </Card>}
    </Page>
  );
}
