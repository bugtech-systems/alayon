'use client';
// Scenarios: the store's own conversations to test, each with a goal and a persona
// that plays the customer. Run them in Strict, Open and Training and compare: did each
// mode reach the goal, in how many turns, with how many questions. Simulations stop at
// the yes/no confirmation, so nothing is ever written to the POS.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Pencil, Play, Plus, Trash2, UserRound } from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can } from '@/lib/auth/roles';
import { AI_MODES, playground, type AiMode } from '@/lib/api/turns';
import { describeGoal, scenariosApi, turnText, type Persona, type StoreScenario } from '@/lib/api/scenarios';
import { Page, PageHeader } from '@/components/layout/Page';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Empty } from '@/components/ui/Empty';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';
import { ScenarioEditor } from '@/components/scenarios/ScenarioEditor';
import { PersonaEditor } from '@/components/scenarios/PersonaEditor';
import { SimMatrix } from '@/components/scenarios/SimMatrix';
import { dateTime } from '@/lib/format';

const MODES: AiMode[] = ['strict', 'open', 'training'];

function slotNames(schema: unknown): string[] {
  let list = schema;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { return []; } }
  return Array.isArray(list) ? list.map((d) => (typeof d === 'string' ? d : (d as { name?: string })?.name)).filter((x): x is string => Boolean(x)) : [];
}

export default function ScenariosPage() {
  const { session } = useAuth();
  const tenant = session?.user.tenant_id;
  const canRun = can(session?.user.role, 'scenarios.run');
  const client = useQueryClient();
  const scenarios = useQuery({ queryKey: ['store-scenarios', tenant], queryFn: scenariosApi.list, enabled: Boolean(session) });
  const personas = useQuery({ queryKey: ['personas', tenant], queryFn: scenariosApi.personas, enabled: Boolean(session) });
  const templates = useQuery({ queryKey: ['scenario-templates'], queryFn: scenariosApi.templates, enabled: Boolean(session), staleTime: 600_000 });
  const intents = useQuery({ queryKey: ['pg-intents'], queryFn: playground.intents, enabled: Boolean(session), staleTime: 300_000 });
  const slotHints = [...new Set((intents.data?.intents ?? []).flatMap((i) => slotNames(i.slot_schema)))];

  const [editing, setEditing] = useState<StoreScenario | 'new' | null>(null);
  const [persona, setPersona] = useState<Persona | 'new' | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [modes, setModes] = useState<AiMode[]>(MODES);
  const [runId, setRunId] = useState<string | null>(null);
  const [showTemplates, setShowTemplates] = useState(false);

  const runs = useQuery({ queryKey: ['sim-runs', tenant], queryFn: scenariosApi.runs, enabled: Boolean(session) });
  const shownId = runId ?? runs.data?.runs[0]?.id ?? null;
  const run = useQuery({
    queryKey: ['sim-run', shownId],
    queryFn: () => scenariosApi.run(shownId!),
    enabled: Boolean(shownId),
    refetchInterval: (q) => (q.state.data?.run.status === 'running' ? 3000 : false),
  });

  const refresh = () => { void client.invalidateQueries({ queryKey: ['store-scenarios', tenant] }); void client.invalidateQueries({ queryKey: ['personas', tenant] }); };
  const start = useMutation({
    mutationFn: () => scenariosApi.simulate({ scenario_ids: [...chosen], modes }),
    onSuccess: (r) => { setRunId(r.run_id); void client.invalidateQueries({ queryKey: ['sim-runs', tenant] }); },
  });
  const copy = useMutation({ mutationFn: (id: string) => scenariosApi.copyTemplate(id), onSuccess: refresh });
  const remove = useMutation({ mutationFn: (id: string) => scenariosApi.remove(id), onSuccess: (_r, id) => { setChosen((o) => { const s = new Set(o); s.delete(id); return s; }); refresh(); } });
  const removePersona = useMutation({ mutationFn: (id: string) => scenariosApi.removePersona(id), onSuccess: refresh });

  const list = scenarios.data?.scenarios ?? [];
  const people = personas.data?.personas ?? [];
  const personaName = (id: string | null) => people.find((p) => p.id === id)?.label ?? null;
  const toggle = (id: string) => setChosen((o) => { const s = new Set(o); if (s.has(id)) s.delete(id); else s.add(id); return s; });
  const running = run.data?.run.status === 'running';

  return (
    <Page>
      <PageHeader title="Scenarios" description="Goals for this store’s agent, played by a persona in each AI mode. Simulations stop at the confirmation, so nothing reaches the POS."
        actions={canRun ? <Button onClick={() => setEditing('new')}><Plus size={14} /> New scenario</Button> : undefined} />

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        <Card>
          <div className="flex flex-wrap items-center gap-3 p-3 border-b border-border">
            <h2 className="text-sm font-medium">This store’s scenarios</h2>
            <fieldset className="flex flex-wrap items-center gap-3 text-xs ml-auto">
              <legend className="sr-only">Modes to run</legend>
              {MODES.map((m) => (
                <label key={m} className="flex items-center gap-1.5" title={AI_MODES[m].help}>
                  <input type="checkbox" checked={modes.includes(m)} onChange={(e) => setModes((o) => (e.target.checked ? [...o, m] : o.filter((x) => x !== m)))} />
                  {AI_MODES[m].label}
                </label>
              ))}
            </fieldset>
            {canRun && (
              <Button size="sm" onClick={() => start.mutate()} disabled={!chosen.size || !modes.length || start.isPending || running}>
                <Play size={13} /> {running ? 'Running…' : `Run ${chosen.size || ''} in ${modes.length} mode${modes.length === 1 ? '' : 's'}`}
              </Button>
            )}
          </div>
          <FormStatus className="px-3 pt-2" error={start.error ?? copy.error ?? remove.error} />
          {scenarios.isLoading ? <Loading className="p-4" />
            : scenarios.isError ? <LoadError what="the scenarios" error={scenarios.error} onRetry={() => scenarios.refetch()} />
            : !list.length ? (
              <Empty title="No scenarios yet" description="Write one, or copy a built-in template below and adjust its goal." />
            ) : (
              <ul className="divide-y divide-border">
                {list.map((s) => (
                  <li key={s.id} className="flex gap-3 p-3 text-sm">
                    <input type="checkbox" className="mt-1" checked={chosen.has(s.id)} onChange={() => toggle(s.id)} aria-label={`Run ${s.title}`} />
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <b className="font-medium">{s.title}</b>
                        {s.template_id && <Badge>from a template</Badge>}
                        {personaName(s.persona_id) && <Badge tone="blue"><UserRound size={11} aria-hidden /> {personaName(s.persona_id)}</Badge>}
                      </div>
                      <p className="text-xs text-muted">Goal: {describeGoal(s.goal)}</p>
                      <p className="text-xs text-muted-2 truncate" title={s.turns.map(turnText).join(' / ')}>Starts with “{turnText(s.turns[0] ?? '')}”{s.turns.length > 1 ? ` and ${s.turns.length - 1} more` : ''}</p>
                    </div>
                    {canRun && (
                      <div className="flex items-start gap-1">
                        <Button size="sm" variant="ghost" aria-label={`Edit ${s.title}`} onClick={() => setEditing(s)}><Pencil size={13} /></Button>
                        <Button size="sm" variant="ghost" aria-label={`Delete ${s.title}`} disabled={remove.isPending} onClick={() => remove.mutate(s.id)}><Trash2 size={13} /></Button>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          <div className="border-t border-border">
            <button type="button" className="w-full text-left px-3 py-2 text-xs text-muted hover:text-foreground" aria-expanded={showTemplates} onClick={() => setShowTemplates((v) => !v)}>
              {showTemplates ? 'Hide' : 'Show'} built-in templates ({templates.data?.scenarios.length ?? 0})
            </button>
            {showTemplates && (
              <ul className="divide-y divide-border border-t border-border">
                {(templates.data?.scenarios ?? []).map((t) => (
                  <li key={t.id} className="flex items-center gap-3 px-3 py-2 text-xs">
                    <div className="min-w-0 flex-1">
                      <div className="font-medium text-sm">{t.title}</div>
                      <div className="text-muted-2 truncate">{t.turns.join(' / ')}</div>
                    </div>
                    <Badge>{t.category.replaceAll('_', ' ')}</Badge>
                    {canRun && <Button size="sm" variant="secondary" disabled={copy.isPending} onClick={() => copy.mutate(t.id)}><Copy size={12} /> Copy to this store</Button>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Card>

        <Card>
          <div className="flex items-center gap-2 p-3 border-b border-border">
            <h2 className="text-sm font-medium">Personas</h2>
            {canRun && <Button size="sm" variant="secondary" className="ml-auto" onClick={() => setPersona('new')}><Plus size={13} /> New</Button>}
          </div>
          {personas.isLoading ? <Loading className="p-4" /> : !people.length ? (
            <Empty title="No personas" description="A persona answers the agent’s questions, like quantity or delivery day." />
          ) : (
            <ul className="divide-y divide-border">
              {people.map((p) => (
                <li key={p.id} className="p-3 text-xs space-y-1">
                  <div className="flex items-center gap-2">
                    <b className="text-sm font-medium">{p.label}</b>
                    {p.contact_number && <span className="font-mono text-muted-2">{p.contact_number}</span>}
                    {canRun && (
                      <span className="ml-auto flex gap-1">
                        <Button size="sm" variant="ghost" aria-label={`Edit ${p.label}`} onClick={() => setPersona(p)}><Pencil size={12} /></Button>
                        <Button size="sm" variant="ghost" aria-label={`Delete ${p.label}`} onClick={() => removePersona.mutate(p.id)}><Trash2 size={12} /></Button>
                      </span>
                    )}
                  </div>
                  <p className="text-muted">{Object.entries(p.answers).map(([k, v]) => `${k.replaceAll('_', ' ')} ${v}`).join(', ') || 'No answers'}</p>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <Card className="mt-4">
        <div className="flex flex-wrap items-center gap-2 p-3 border-b border-border">
          <h2 className="text-sm font-medium">Results</h2>
          {run.data && (
            <span className="text-xs text-muted">
              {run.data.run.summary.reached ?? 0} of {run.data.run.summary.of ?? 0} reached · started {dateTime(run.data.run.started_at)}
            </span>
          )}
          {(runs.data?.runs.length ?? 0) > 1 && (
            <label className="ml-auto flex items-center gap-2 text-xs text-muted">Run
              <select className="h-8 rounded-md bg-surface-2 border border-border px-2 text-xs" value={shownId ?? ''} onChange={(e) => setRunId(e.target.value)}>
                {runs.data!.runs.map((r) => <option key={r.id} value={r.id}>{dateTime(r.started_at)} · {r.summary.reached ?? 0}/{r.summary.of ?? 0}</option>)}
              </select>
            </label>
          )}
        </div>
        <div className="p-3">
          {!shownId ? <Empty title="No simulations yet" description="Tick scenarios above, choose the modes and run them. Each mode gets its own test conversation." />
            : run.isLoading ? <Loading />
            : run.isError ? <LoadError what="the simulation" error={run.error} onRetry={() => run.refetch()} />
            : run.data ? (
              <>
                {run.data.run.error && <p role="alert" className="text-xs text-danger mb-2">{run.data.run.error}</p>}
                <SimMatrix run={run.data.run} />
              </>
            ) : null}
        </div>
      </Card>

      {editing && <ScenarioEditor scenario={editing} personas={people} onClose={() => setEditing(null)} onSaved={refresh} />}
      {persona && <PersonaEditor persona={persona} slotHints={slotHints} onClose={() => setPersona(null)} onSaved={refresh} />}
    </Page>
  );
}
