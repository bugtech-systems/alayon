'use client';
// Scenarios tab of Reports: pick a scripted conversation, run it on the live agent and
// POS (after a confirmation), and read each run's turns and goal checks. The run list
// carries the pass/fail totals, so there is one place to look at scenario outcomes.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Download, Play, X } from 'lucide-react';
import { api } from '@/lib/api/client';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can } from '@/lib/auth/roles';
import { dateTime, duration, words } from '@/lib/format';
import { Card, CardBody, CardTitle } from '@/components/ui/Card';
import { Badge, type BadgeTone } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Select } from '@/components/ui/Select';
import { Empty } from '@/components/ui/Empty';
import { Stat, StatGrid } from '@/components/ui/Stat';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';
import { cn } from '@/lib/cn';

type Scenario = { id: string; title: string; category: string; description: string | null; writes: boolean; turns: string[]; verify: string[] };
type CheckRow = { name: string; pass: boolean; detail?: string };
type Result = {
  id: string; title: string; status: string; reason?: string; error?: string; verify: CheckRow[];
  turns: { n: number; user: string; reply: string; intent: string; stage: string; ms: number; checks: CheckRow[] }[];
};
type Run = {
  id: string; label: string | null; status: string; error?: string; started_at: number;
  summary?: { done?: number; of?: number; passed?: number; failed?: number; skipped?: number; errors?: number; pass_rate?: number | null };
  results?: Result[];
};

const TONE: Record<string, BadgeTone> = { passed: 'green', failed: 'red', error: 'red', errors: 'red', running: 'blue', skipped: 'slate', done: 'green' };
const tone = (s: string) => TONE[s] ?? 'slate';

function Checks({ checks }: { checks: CheckRow[] }) {
  return (
    <ul className="space-y-0.5 text-xs">
      {checks.map((c, i) => (
        <li key={i} className={cn('flex items-start gap-1.5', c.pass ? 'text-success' : 'text-danger')}>
          {c.pass ? <Check size={12} className="mt-0.5 shrink-0" /> : <X size={12} className="mt-0.5 shrink-0" />}
          <span><span className="text-foreground">{words(c.name)}</span>{c.detail && <span className="text-muted"> · {c.detail}</span>}</span>
        </li>
      ))}
    </ul>
  );
}

export function ScenarioRuns({ initialRunId }: { initialRunId: string }) {
  const { session } = useAuth();
  const client = useQueryClient();
  const canRun = can(session?.user.role, 'scenarios.run');
  const [scenarioId, setScenarioId] = useState('');
  const [runId, setRunId] = useState(initialRunId);
  const [confirmed, setConfirmed] = useState(false);

  const catalog = useQuery({ queryKey: ['scenarios', 'catalog'], queryFn: ({ signal }) => api<{ scenarios: Scenario[] }>('/scenarios', { signal }) });
  const history = useQuery({
    queryKey: ['scenarios', 'history'],
    queryFn: ({ signal }) => api<{ runs: Run[] }>('/scenarios/runs', { signal }),
    refetchInterval: (q) => (q.state.data?.runs.some((r) => r.status === 'running') ? 4000 : false),
  });
  const detail = useQuery({
    queryKey: ['scenarios', 'run', runId],
    queryFn: ({ signal }) => api<{ run: Run }>(`/scenarios/runs/${encodeURIComponent(runId)}`, { signal }),
    enabled: Boolean(runId),
    refetchInterval: (q) => (q.state.data?.run.status === 'running' ? 2000 : false),
  });
  const launch = useMutation({
    mutationFn: (s: Scenario) => api<{ run_id: string }>('/scenarios/run', { method: 'POST', body: { ids: [s.id], label: s.title.slice(0, 120) } }),
    onSuccess: ({ run_id }) => { setRunId(run_id); setConfirmed(false); void client.invalidateQueries({ queryKey: ['scenarios', 'history'] }); },
  });
  const download = useMutation({
    mutationFn: async (id: string) => {
      const report = await api<string>(`/scenarios/runs/${encodeURIComponent(id)}/report.md`, { headers: { accept: 'text/markdown' } });
      const url = URL.createObjectURL(new Blob([report], { type: 'text/markdown;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url; a.download = `scenario-report-${id}.md`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },
  });

  const scenario = catalog.data?.scenarios.find((s) => s.id === scenarioId);
  const runs = history.data?.runs ?? [];
  const busy = runs.some((r) => r.status === 'running');
  const total = (k: 'passed' | 'failed' | 'errors' | 'skipped') => runs.reduce((n, r) => n + (r.summary?.[k] ?? 0), 0);
  const run = detail.data?.run;

  return (
    <div className="space-y-4">
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardTitle title="Run a scenario" sub="A scripted conversation on the live agent, checked against the POS." />
          <CardBody className="space-y-3">
            {catalog.isError ? <LoadError what="the scenarios" error={catalog.error} onRetry={() => catalog.refetch()} className="p-0" /> : (
              <Select aria-label="Scenario" value={scenarioId} disabled={launch.isPending || catalog.isPending}
                onChange={(e) => { setScenarioId(e.target.value); setConfirmed(false); launch.reset(); }}>
                <option value="">{catalog.isPending ? 'Loading scenarios…' : 'Pick a scenario'}</option>
                {catalog.data?.scenarios.map((s) => <option key={s.id} value={s.id}>{words(s.category)} · {s.title}{s.writes ? ' (writes)' : ''}</option>)}
              </Select>
            )}
            {scenario && (
              <div className="space-y-3 text-sm">
                {scenario.description && <p className="text-muted">{scenario.description}</p>}
                <div>
                  <h3 className="text-xs font-medium text-muted mb-1">Customer says</h3>
                  <ol className="list-decimal space-y-0.5 pl-5">{scenario.turns.map((t, i) => <li key={i}>{t}</li>)}</ol>
                </div>
                {scenario.verify.length > 0 && (
                  <div>
                    <h3 className="text-xs font-medium text-muted mb-1">Goal checks</h3>
                    <ul className="list-disc pl-5">{scenario.verify.map((v, i) => <li key={i}>{words(v)}</li>)}</ul>
                  </div>
                )}
                {canRun ? (
                  <>
                    <label className="flex items-start gap-2 text-xs">
                      <input type="checkbox" className="mt-0.5 accent-brand-500" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
                      {scenario.writes ? 'This run creates real records in the open POS store (and cancels orders afterwards).' : 'This run reads from the open POS store.'}
                    </label>
                    <Button disabled={!confirmed || launch.isPending || busy} onClick={() => launch.mutate(scenario)}>
                      <Play size={14} /> {launch.isPending ? 'Starting…' : busy ? 'Another run is going' : 'Run scenario'}
                    </Button>
                    <FormStatus error={launch.error} />
                  </>
                ) : <p className="text-xs text-muted">Trainers, managers and owners can start runs.</p>}
              </div>
            )}
          </CardBody>
        </Card>

        <Card>
          <CardTitle title="Recent runs" sub="The latest 20 runs for this store, with their totals." />
          <CardBody className="space-y-3">
            {history.isPending ? <Loading /> : history.isError ? <LoadError what="the runs" error={history.error} onRetry={() => history.refetch()} className="p-0" />
              : runs.length === 0 ? <Empty className="py-6" title="No runs yet" description="Pick a scenario and run it." /> : (
                <>
                  <StatGrid className="lg:grid-cols-4">
                    <Stat label="Passed" value={total('passed')} tone="good" />
                    <Stat label="Failed" value={total('failed')} tone={total('failed') ? 'bad' : undefined} />
                    <Stat label="Errors" value={total('errors')} tone={total('errors') ? 'bad' : undefined} />
                    <Stat label="Skipped" value={total('skipped')} />
                  </StatGrid>
                  <ul className="divide-y divide-border text-sm">
                    {runs.map((r) => (
                      <li key={r.id}>
                        <button type="button" aria-pressed={r.id === runId} onClick={() => setRunId(r.id)}
                          className={cn('w-full flex items-center gap-2 py-2 text-left rounded-md px-1 hover:bg-surface-2', r.id === runId && 'bg-surface-2')}>
                          <span className="flex-1 min-w-0 truncate">{r.label || dateTime(r.started_at)}</span>
                          {r.summary?.pass_rate != null && <span className="text-xs text-muted tabular-nums">{r.summary.pass_rate}%</span>}
                          <Badge tone={tone(r.status)}>{r.status}</Badge>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
          </CardBody>
        </Card>
      </div>

      {runId && (detail.isPending ? <Loading /> : detail.isError ? <LoadError what="the run" error={detail.error} onRetry={() => detail.refetch()} /> : run && (
        <Card>
          <CardTitle
            title={run.label || `Run of ${dateTime(run.started_at)}`}
            sub={`${run.status}${run.summary?.of != null ? ` · ${run.summary.done ?? 0} of ${run.summary.of} done` : ''}`}
            actions={<Button size="sm" variant="secondary" disabled={download.isPending} onClick={() => download.mutate(run.id)}><Download size={13} /> {download.isPending ? 'Preparing…' : 'Markdown report'}</Button>}
          />
          <CardBody className="space-y-3">
            <FormStatus error={download.error ?? run.error} />
            {run.results?.length ? run.results.map((r) => (
              <details key={r.id} open className="rounded-lg border border-border p-3">
                <summary className="flex items-center gap-2 cursor-pointer text-sm font-medium">
                  <span className="flex-1">{r.title}</span><Badge tone={tone(r.status)}>{r.status}</Badge>
                </summary>
                {(r.error || r.reason) && <p className="mt-2 text-xs text-muted">{r.error || r.reason}</p>}
                <ol className="mt-2 divide-y divide-border">
                  {r.turns.map((t) => (
                    <li key={t.n} className="py-2.5 space-y-1">
                      <p className="text-sm font-medium">{t.n}. {t.user}</p>
                      <p className="text-sm whitespace-pre-wrap">{t.reply}</p>
                      <p className="text-[11px] text-muted font-mono">{t.intent} · {t.stage} · {duration(t.ms)}</p>
                      <Checks checks={t.checks} />
                    </li>
                  ))}
                </ol>
                {r.verify.length > 0 && <div className="mt-2 border-t border-border pt-2"><h3 className="text-xs font-medium text-muted mb-1">Goal checks</h3><Checks checks={r.verify} /></div>}
              </details>
            )) : <p className="text-sm text-muted">{run.status === 'running' ? 'The first scenario is still running…' : 'No results recorded.'}</p>}
          </CardBody>
        </Card>
      ))}
    </div>
  );
}
