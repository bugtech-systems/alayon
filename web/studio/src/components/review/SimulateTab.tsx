'use client';
// Review › Simulate: replay a real conversation, or messages a reviewer types, through each
// AI mode on fresh sessions, and see which turns now go differently. A replayed session
// expects each turn to land on the intent the agent picked the first time. Runs in the
// background on the API; nothing is written to the POS (a run stops at the confirmation
// question). Replaces the old Scenarios page and Reports › Simulation.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FlaskConical, Play } from 'lucide-react';
import { AI_MODES, type AiMode } from '@/lib/api/turns';
import { ApiError } from '@/lib/api/client';
import { parseMessages, simulateApi, type SimResult, type SimRun } from '@/lib/api/simulate';
import { dateTime, seconds } from '@/lib/format';
import { cn } from '@/lib/cn';
import { Badge, type BadgeTone } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Empty } from '@/components/ui/Empty';
import { Field } from '@/components/ui/Field';
import { Textarea } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';

const MODES = Object.keys(AI_MODES) as AiMode[];
type Source = 'session' | 'messages';

const RUN_TONE: Record<SimRun['status'], BadgeTone> = { running: 'brand', passed: 'green', failed: 'yellow', error: 'red' };
const RUN_LABEL: Record<SimRun['status'], string> = { running: 'Running', passed: 'All matched', failed: 'Changes found', error: 'Error' };
/** Runs made by the removed Scenarios page have no replays and no per-mode summary. */
const isLegacy = (r: SimRun) => !r.options?.replays;
const runLabel = (r: SimRun) => (isLegacy(r) && r.status !== 'running' ? 'Old scenario run' : RUN_LABEL[r.status]);
const runTone = (r: SimRun): BadgeTone => (isLegacy(r) ? 'slate' : RUN_TONE[r.status]);

export function SimulateTab({ canRun, initialSession = '' }: { canRun: boolean; initialSession?: string }) {
  const client = useQueryClient();
  const [source, setSource] = useState<Source>(initialSession ? 'session' : 'messages');
  const [sessionId, setSessionId] = useState(initialSession);
  const [text, setText] = useState('Magkano po ang 5 gallon refill?\nPa-order po ng 2 gallons => order_create');
  const [modes, setModes] = useState<AiMode[]>(['strict', 'open']);
  const [openRun, setOpenRun] = useState<string | null>(null);

  const sessions = useQuery({ queryKey: ['simulate', 'sessions'], queryFn: simulateApi.sessions, enabled: source === 'session' });
  const runs = useQuery({
    queryKey: ['simulate', 'runs'], queryFn: simulateApi.runs,
    refetchInterval: (q) => (q.state.data?.runs.some((r) => r.status === 'running') ? 3000 : false),
  });
  const latest = openRun ?? runs.data?.runs[0]?.id ?? null;
  const detail = useQuery({
    queryKey: ['simulate', 'run', latest], queryFn: () => simulateApi.run(latest!), enabled: !!latest,
    refetchInterval: (q) => (q.state.data?.run.status === 'running' ? 3000 : false),
  });

  const messages = parseMessages(text);
  const start = useMutation({
    mutationFn: () => simulateApi.start(source === 'session' ? { session_id: sessionId, modes } : { messages, modes }),
    onSuccess: (r) => { setOpenRun(r.run_id); client.invalidateQueries({ queryKey: ['simulate', 'runs'] }); },
  });
  const ready = modes.length > 0 && (source === 'session' ? !!sessionId : messages.length > 0);
  const busy = runs.data?.runs.some((r) => r.status === 'running');

  return (
    <div className="space-y-4">
      <Card className="p-4 space-y-4">
        <div>
          <h2 className="font-semibold">Simulate</h2>
          <p className="text-sm text-muted max-w-3xl">
            Replay a conversation, or try new messages, in each mode on fresh sessions with the agent as it is now.
            A replay expects every turn to land on the intent it got the first time, so you see what changed.
            Nothing is written to the POS: a run stops when the agent asks the customer to confirm.
          </p>
        </div>

        <fieldset className="flex flex-wrap gap-4 text-sm">
          <legend className="sr-only">What to simulate</legend>
          {([['session', 'Replay a conversation'], ['messages', 'Type messages']] as const).map(([k, label]) => (
            <label key={k} className="flex items-center gap-1.5">
              <input type="radio" name="sim-source" checked={source === k} onChange={() => setSource(k)} /> {label}
            </label>
          ))}
        </fieldset>

        {source === 'session' ? (
          <Field label="Conversation" hint={sessions.isError ? 'Could not load conversations.' : 'Recent conversations from Chat, the Playground and customers.'}>
            {(p) => (
              <Select {...p} value={sessionId} onChange={(e) => setSessionId(e.target.value)}>
                <option value="">{sessions.isLoading ? 'Loading…' : 'Pick a conversation'}</option>
                {initialSession && !sessions.data?.some((s) => s.id === initialSession) && <option value={initialSession}>{initialSession}</option>}
                {sessions.data?.map((s) => (
                  <option key={s.id} value={s.id}>
                    {dateTime(s.last_active_at)} · {s.turn_count} turns · {s.current_intent ?? 'no intent'}{s.contact_number ? ` · ${s.contact_number}` : ''}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        ) : (
          <Field label="Customer messages" hint="One per line, sent in order on one session. Add => intent to expect an intent, e.g. Pa-order po => order_create">
            {(p) => <Textarea {...p} rows={5} value={text} onChange={(e) => setText(e.target.value)} className="font-mono text-xs" />}
          </Field>
        )}

        <fieldset className="flex flex-wrap items-center gap-3 text-sm">
          <legend className="sr-only">Modes to compare</legend>
          <span className="text-muted text-xs">Modes</span>
          {MODES.map((m) => (
            <label key={m} className="flex items-center gap-1.5" title={AI_MODES[m].help}>
              <input type="checkbox" checked={modes.includes(m)}
                onChange={(e) => setModes((cur) => (e.target.checked ? MODES.filter((x) => x === m || cur.includes(x)) : cur.filter((x) => x !== m)))} />
              {AI_MODES[m].label}
            </label>
          ))}
          <span className="flex-1" />
          <Button disabled={!canRun || !ready || start.isPending || busy} onClick={() => start.mutate()}
            title={!canRun ? 'Owners, managers and trainers can run simulations' : busy ? 'A simulation is already running' : undefined}>
            <Play size={14} /> {start.isPending ? 'Starting…' : 'Run simulation'}
          </Button>
        </fieldset>
        {start.isError && <p role="alert" className="text-sm text-danger">{start.error instanceof ApiError ? start.error.message : 'Could not start the simulation.'}</p>}
      </Card>

      {runs.data && runs.data.runs.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs" aria-label="Recent simulations">
          <span className="text-muted">Recent</span>
          {runs.data.runs.map((r) => (
            <button key={r.id} type="button" onClick={() => setOpenRun(r.id)} aria-pressed={latest === r.id}
              className={cn('rounded-md border px-2 py-1 hover:border-brand-400', latest === r.id ? 'border-brand-400' : 'border-border')}>
              {dateTime(r.started_at)} <Badge tone={runTone(r)} className="ml-1">{runLabel(r)}</Badge>
            </button>
          ))}
        </div>
      )}

      {detail.data?.run ? <RunView run={detail.data.run} />
        : !runs.isLoading && !runs.data?.runs.length && (
          <Card><Empty icon={<FlaskConical size={18} />} title="No simulations yet" description="Pick a conversation or type messages, choose the modes, and run." /></Card>
        )}
    </div>
  );
}

function RunView({ run }: { run: SimRun }) {
  const results = run.results ?? [];
  const modes = run.options.modes;
  const titles = [...new Set(results.map((r) => r.title))];
  const done = results.length;
  const of = run.summary.of ?? done;

  return (
    <div className="space-y-4">
      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-semibold text-sm">Simulation {dateTime(run.started_at)}</h3>
          <Badge tone={runTone(run)}>{runLabel(run)}</Badge>
          {run.status === 'running' && <span role="status" className="text-xs text-muted">{done} of {of} replays finished…</span>}
        </div>
        {isLegacy(run) && <p className="text-xs text-muted">Made by the old Scenarios page: its goals and checks are not shown, only the turns.</p>}
        {run.error && <p className="text-sm text-danger">{run.error}</p>}
        <dl className="grid gap-3" style={{ gridTemplateColumns: `repeat(${Math.max(modes.length, 1)}, minmax(0, 1fr))` }}>
          {modes.map((m) => {
            const s = isLegacy(run) ? undefined : run.summary.by_mode?.[m];
            return (
              <div key={m} className="rounded-lg border border-border p-3 text-xs space-y-1">
                <dt className="font-medium text-sm">{AI_MODES[m].label}</dt>
                {s ? (
                  <dd className="space-y-0.5 text-muted">
                    {s.checked > 0 && <p className={cn('font-medium', s.matched === s.checked ? 'text-success' : 'text-warning')}>{s.matched}/{s.checked} intents as before</p>}
                    <p>{s.turns} turns · {s.asked} asked · {s.fallbacks} fallback</p>
                    <p>median {seconds(s.median_ms)}</p>
                  </dd>
                ) : <dd className="text-muted">{run.status === 'running' ? 'waiting…' : 'no summary'}</dd>}
              </div>
            );
          })}
        </dl>
      </Card>

      {titles.map((title) => <ReplayTable key={title} title={title} modes={modes} results={results.filter((r) => r.title === title)} />)}
    </div>
  );
}

function ReplayTable({ title, modes, results }: { title: string; modes: AiMode[]; results: SimResult[] }) {
  const byMode = Object.fromEntries(results.map((r) => [r.mode, r])) as Partial<Record<AiMode, SimResult>>;
  const rows = Math.max(0, ...results.map((r) => r.turns.length));
  const users = Array.from({ length: rows }, (_, i) => results.find((r) => r.turns[i])?.turns[i]);
  return (
    <Card className="p-0 overflow-x-auto">
      <table className="w-full text-sm min-w-[640px]">
        <caption className="text-left px-3 pt-3 pb-1 font-medium text-sm">{title}</caption>
        <thead>
          <tr className="text-left text-xs text-muted border-b border-border">
            <th scope="col" className="px-3 py-2 w-1/4">Customer</th>
            {modes.map((m) => <th key={m} scope="col" className="px-3 py-2">{AI_MODES[m].label}</th>)}
          </tr>
        </thead>
        <tbody>
          {users.map((u, i) => (
            <tr key={i} className="border-b border-border/60 align-top">
              <th scope="row" className="px-3 py-2 font-normal">
                <p>{u?.user}</p>
                {u?.expect_intent && <p className="text-[11px] text-muted mt-1">before: <span className="font-mono">{u.expect_intent}</span></p>}
              </th>
              {modes.map((m) => {
                const t = byMode[m]?.turns[i];
                if (!t) return <td key={m} className="px-3 py-2 text-xs text-muted">{byMode[m] ? '—' : 'queued'}</td>;
                return (
                  <td key={m} className="px-3 py-2">
                    <div className="flex flex-wrap items-center gap-1 mb-1">
                      <Badge tone={t.matched === false ? 'yellow' : t.matched ? 'green' : 'slate'} className="font-mono">{t.intent ?? 'no intent'}</Badge>
                      {t.matched === false && <span className="text-[11px] text-warning">changed</span>}
                      {t.stage && t.stage !== 'respond' && t.stage !== 'reply' && <Badge tone={t.stage === 'fallback' ? 'red' : 'blue'}>{t.stage}</Badge>}
                      <span className="text-[11px] text-muted ml-auto">{seconds(t.ms)}</span>
                    </div>
                    {t.error ? <p className="text-xs text-danger">{t.error}</p> : <p className="text-xs whitespace-pre-wrap line-clamp-4">{t.reply}</p>}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="text-xs text-muted">
            <th scope="row" className="px-3 py-2 text-left font-medium">Ended</th>
            {modes.map((m) => {
              const r = byMode[m];
              return (
                <td key={m} className="px-3 py-2">
                  {r ? <>{r.reason ?? 'all messages sent'}{r.session_id && <> · <a className="underline" href={`/reports?session=${encodeURIComponent(r.session_id)}`}>open in Reports</a></>}</> : '—'}
                </td>
              );
            })}
          </tr>
        </tfoot>
      </table>
    </Card>
  );
}
