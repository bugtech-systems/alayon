'use client';
// Procedures: how the store carries out an intent, step by step. Each step has an
// instruction, an optional POS tool with where its arguments come from, what must be
// known first, and where to go next. Only drafts are edited; owners and managers
// activate a version, which retires the one before it.
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, ListOrdered, Plus, Trash2 } from 'lucide-react';
import { catalog, memory, STEP_ACTIONS, type Procedure, type ProcedureInput, type ProcedureStep, type StepAction, type ToolSpec } from '@/lib/api/memory';
import { ACTION_META, StepSummary } from './StepSummary';
import { ApiError } from '@/lib/api/client';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { ChipInput } from '@/components/ui/ChipInput';
import { Empty } from '@/components/ui/Empty';
import { Field } from '@/components/ui/Field';
import { Input, Textarea } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Sheet } from '@/components/ui/Sheet';
import { fieldErrors, IntentSelect, Toolbar, UsageLine, useIntentNames, useMemoryUsage } from './shared';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';

const STATUS_TONE = { active: 'green', draft: 'yellow', retired: 'slate' } as const;
const REQUIRE_HINTS = ['customer.id', 'customer.phone', 'confirmation', 'slots.quantity', 'slots.delivery_date', 'slots.contact_number', 'slots.order_id'];

export const blankStep = (): ProcedureStep => ({ action: null, slot: null, when: null, goto: null, instruction: '', tool: null, args_map: {}, requires: [], on_success: null, on_failure: null, next_intent: null });

export function ProceduresTab({ canEdit, canActivate }: { canEdit: boolean; canActivate: boolean }) {
  const [intent, setIntent] = useState('');
  const [editing, setEditing] = useState<{ base: Procedure | null; asNew: boolean } | null>(null);
  const list = useQuery({ queryKey: ['memory', 'procedures', intent], queryFn: () => memory.procedures({ intent: intent || undefined }) });
  const groups = useMemo(() => {
    const m = new Map<string, Procedure[]>();
    for (const p of list.data?.rows ?? []) m.set(p.intent, [...(m.get(p.intent) ?? []), p]);
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [list.data]);
  const usage = useMemoryUsage((list.data?.rows ?? []).map((p) => p.id));

  return (
    <div>
      <Toolbar type="procedures" intent={intent} onIntent={setIntent} canEdit={canEdit}
        onAdd={() => setEditing({ base: null, asNew: true })} addLabel="New procedure" />
      {list.isLoading ? <Loading className="p-4" />
        : list.isError ? <LoadError what={"procedures"} error={list.error} onRetry={() => list.refetch()} />
        : groups.length === 0 ? (
          <Empty icon={<ListOrdered size={18} />} title="No procedures yet"
            description="Write down how the store handles an intent: what to ask, which POS tool to call, what to do when it fails." />
        ) : (
          <div className="divide-y divide-border">
            {groups.map(([name, versions]) => (
              <section key={name} className="px-4 py-3" aria-label={`Procedure for ${name}`}>
                <h3 className="text-xs font-mono text-brand-200 mb-2">{name}</h3>
                <ul className="space-y-2">
                  {versions.map((p) => (
                    <li key={p.id} className="rounded-lg border border-border bg-surface-2/50 p-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone={STATUS_TONE[p.status]}>{p.status}</Badge>
                        <span className="text-xs text-muted">v{p.version} · {p.steps.length} step{p.steps.length === 1 ? '' : 's'}{p.created_by ? ` · ${p.created_by}` : ''}</span>
                        <div className="ml-auto flex gap-1.5">
                          {p.status === 'draft' && canEdit && <Button size="sm" variant="secondary" onClick={() => setEditing({ base: p, asNew: false })}>Edit</Button>}
                          {p.status !== 'draft' && canEdit && <Button size="sm" variant="ghost" onClick={() => setEditing({ base: p, asNew: true })}>New draft from this</Button>}
                          {!canEdit && <Button size="sm" variant="ghost" onClick={() => setEditing({ base: p, asNew: false })}>View</Button>}
                          {p.status !== 'active' && canActivate && <ActivateButton id={p.id} />}
                          {p.status !== 'active' && canEdit && <DeleteButton id={p.id} />}
                        </div>
                      </div>
                      <p className="text-sm mt-2">{p.goal}</p>
                      {p.learned_as && <p className="text-xs text-muted mt-1"><span className="text-muted-2">Learned as:</span> {p.learned_as}</p>}
                      {p.status !== 'draft' && <UsageLine usage={usage[p.id]} />}
                      <ol className="mt-2 space-y-1 text-xs text-muted list-decimal pl-5">
                        {p.steps.map((s, i) => (
                          <li key={i}><StepSummary step={s} /></li>
                        ))}
                      </ol>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      {editing && (
        <ProcedureEditor key={`${editing.base?.id ?? 'new'}-${editing.asNew}`} base={editing.base} asNew={editing.asNew}
          canEdit={canEdit && (editing.asNew || editing.base?.status === 'draft')} defaultIntent={intent} onClose={() => setEditing(null)} />
      )}
    </div>
  );
}

function ActivateButton({ id }: { id: string }) {
  const qc = useQueryClient();
  const m = useMutation({ mutationFn: () => memory.activateProcedure(id), onSuccess: () => qc.invalidateQueries({ queryKey: ['memory'] }) });
  return (
    <>
      {m.isError && <span role="alert" className="text-[11px] text-danger self-center">{m.error instanceof ApiError ? m.error.message : 'Failed'}</span>}
      <Button size="sm" onClick={() => m.mutate()} disabled={m.isPending} title="Make this the version the agent follows">Activate</Button>
    </>
  );
}

function DeleteButton({ id }: { id: string }) {
  const qc = useQueryClient();
  const [sure, setSure] = useState(false);
  const m = useMutation({ mutationFn: () => memory.deleteProcedure(id), onSuccess: () => qc.invalidateQueries({ queryKey: ['memory'] }) });
  return sure
    ? <Button size="sm" variant="danger" onClick={() => m.mutate()} disabled={m.isPending}>Confirm delete</Button>
    : <Button size="sm" variant="ghost" onClick={() => setSure(true)} aria-label="Delete this version"><Trash2 size={14} /></Button>;
}

function ProcedureEditor({ base, asNew, canEdit, defaultIntent, onClose }: {
  base: Procedure | null; asNew: boolean; canEdit: boolean; defaultIntent: string; onClose: () => void;
}) {
  const qc = useQueryClient();
  const { names } = useIntentNames();
  const tools = useQuery({ queryKey: ['tools'], queryFn: catalog.tools, staleTime: 300_000 });
  const toolList = tools.data?.tools ?? [];
  const [form, setForm] = useState<ProcedureInput>({
    intent: base?.intent ?? defaultIntent,
    goal: base?.goal ?? '',
    preconditions: base?.preconditions ?? [],
    steps: base?.steps.length ? base.steps.map((s) => ({ ...s })) : [blankStep()],
  });
  const setStep = (i: number, patch: Partial<ProcedureStep>) =>
    setForm((f) => ({ ...f, steps: f.steps.map((s, j) => (j === i ? { ...s, ...patch } : s)) }));
  const move = (i: number, d: -1 | 1) => setForm((f) => {
    const steps = [...f.steps];
    const [s] = steps.splice(i, 1);
    steps.splice(i + d, 0, s);
    return { ...f, steps };
  });
  const save = useMutation({
    mutationFn: () => {
      const body: ProcedureInput = { ...form, steps: form.steps.map((s, i) => ({ ...s, no: i + 1 })) };
      return asNew || !base ? memory.createProcedure(body) : memory.updateProcedure(base.id, body);
    },
    onSuccess: async () => { await qc.invalidateQueries({ queryKey: ['memory'] }); onClose(); },
  });
  const errs = save.isError ? fieldErrors(save.error) : { byPath: {}, message: '' };
  const ready = form.intent && form.goal.trim() && form.steps.length > 0 && form.steps.every((s) => s.instruction.trim());

  return (
    <Sheet open wide onClose={onClose}
      title={asNew ? (base ? `New draft from v${base.version}` : 'New procedure') : canEdit ? `Edit draft v${base?.version}` : `Procedure v${base?.version}`}
      description="Typed steps run in order: ask a missing slot, call a tool, confirm, branch, respond. Steps without a type only guide the agent's prompt."
      footer={<>
        <FormStatus className="mr-auto" error={save.isError ? errs.message : null} />
        <Button variant="ghost" onClick={onClose}>{canEdit ? 'Cancel' : 'Close'}</Button>
        {canEdit && <Button onClick={() => save.mutate()} disabled={!ready || save.isPending}>{save.isPending ? 'Saving…' : 'Save draft'}</Button>}
      </>}>
      <fieldset disabled={!canEdit} className="space-y-4">
        <div className="grid sm:grid-cols-[220px_1fr] gap-4">
          <Field label="Intent" error={errs.byPath.intent}>
            {(p) => <IntentSelect {...p} value={form.intent} onChange={(v) => setForm((f) => ({ ...f, intent: v }))} />}
          </Field>
          <Field label="Goal" hint="What a finished run achieves for the customer." error={errs.byPath.goal}>
            {(p) => <Input {...p} value={form.goal} maxLength={500} onChange={(e) => setForm((f) => ({ ...f, goal: e.target.value }))} />}
          </Field>
        </div>
        <Field label="Preconditions" hint="What must hold before the first step: customer is known, store is open…" error={errs.byPath.preconditions}>
          {(p) => <ChipInput {...p} value={form.preconditions} onChange={(v) => setForm((f) => ({ ...f, preconditions: v }))} placeholder="Type and press Enter" />}
        </Field>

        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-medium text-muted">Steps</h3>
            {canEdit && <Button size="sm" variant="secondary" onClick={() => setForm((f) => ({ ...f, steps: [...f.steps, blankStep()] }))} disabled={form.steps.length >= 30}><Plus size={14} /> Add step</Button>}
          </div>
          {form.steps.map((s, i) => (
            <StepEditor key={i} index={i} step={s} count={form.steps.length} tools={toolList} intents={names}
              errors={errs.byPath} canEdit={canEdit}
              onChange={(patch) => setStep(i, patch)}
              onMove={(d) => move(i, d)}
              onRemove={() => setForm((f) => ({ ...f, steps: f.steps.filter((_, j) => j !== i) }))} />
          ))}
        </div>
      </fieldset>
    </Sheet>
  );
}

export function StepEditor({ index, step, count, tools, intents, errors, canEdit, onChange, onMove, onRemove }: {
  index: number; step: ProcedureStep; count: number; tools: ToolSpec[]; intents: string[];
  errors: Record<string, string>; canEdit: boolean;
  onChange: (patch: Partial<ProcedureStep>) => void; onMove: (d: -1 | 1) => void; onRemove: () => void;
}) {
  const tool = tools.find((t) => t.name === step.tool);
  const argNames = Object.keys(tool?.args ?? {});
  const required = new Set(tool?.requires ?? []);
  const e = (k: string) => errors[`steps.${index}.${k}`];
  const stepNos = Array.from({ length: count }, (_, i) => i + 1);

  function pickTool(name: string) {
    const t = tools.find((x) => x.name === name);
    // Keep mappings for arguments the new tool also takes; prefill slots of the same name.
    const args: ProcedureStep['args_map'] = {};
    for (const a of Object.keys(t?.args ?? {})) args[a] = step.args_map[a] ?? `{{slots.${a}}}`;
    onChange({ tool: name || null, args_map: name ? args : {} });
  }

  return (
    <div className="rounded-lg border border-border p-3 space-y-3" role="group" aria-label={`Step ${index + 1}`}>
      <div className="flex items-center gap-2">
        <span className="w-6 h-6 rounded-md bg-surface-3 grid place-items-center text-xs tnum">{index + 1}</span>
        {tool?.mutating && <Badge tone="yellow">writes to the POS: asks the customer to confirm first</Badge>}
        {canEdit && (
          <div className="ml-auto flex gap-1">
            <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => onMove(-1)} disabled={index === 0} aria-label="Move step up"><ArrowUp size={14} /></Button>
            <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => onMove(1)} disabled={index === count - 1} aria-label="Move step down"><ArrowDown size={14} /></Button>
            <Button size="icon" variant="ghost" className="h-7 w-7" onClick={onRemove} disabled={count === 1} aria-label="Remove step"><Trash2 size={14} /></Button>
          </div>
        )}
      </div>
      <div className="grid sm:grid-cols-[180px_1fr] gap-3">
        <Field label="Step type" hint={step.action ? ACTION_META[step.action].help : 'Guidance only: shown to the agent, never run.'} error={e('action')}>
          {(p) => (
            <Select {...p} value={step.action ?? ''} onChange={(ev) => {
              const action = (ev.target.value || null) as StepAction | null;
              onChange({ action, ...(action !== 'ask' ? { slot: null } : {}), ...(action !== 'branch' ? { when: null, goto: null } : {}),
                ...(action && action !== 'tool' ? { tool: null, args_map: {} } : {}) });
            }}>
              <option value="">Guidance only</option>
              {STEP_ACTIONS.map((a) => <option key={a} value={a}>{ACTION_META[a].label}</option>)}
            </Select>
          )}
        </Field>
        {step.action === 'ask' && (
          <Field label="Slot it collects" hint="The turn asks for it only when it is missing." error={e('slot')}>
            {(p) => <Input {...p} className="font-mono" value={step.slot ?? ''} maxLength={41} placeholder="quantity"
              onChange={(ev) => onChange({ slot: ev.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') || null })} />}
          </Field>
        )}
        {step.action === 'branch' && (
          <div className="grid grid-cols-[1fr_130px] gap-3">
            <Field label="When" hint='slots.x, !slots.x, slots.x == "a", slots.x > 3, tool.name.ok; and / or' error={e('when')}>
              {(p) => <Input {...p} className="font-mono text-xs" value={step.when ?? ''} maxLength={200} placeholder="slots.quantity > 10"
                onChange={(ev) => onChange({ when: ev.target.value || null })} />}
            </Field>
            <Field label="Go to" error={e('goto')}>
              {(p) => (
                <Select {...p} value={step.goto ?? ''} onChange={(ev) => onChange({ goto: ev.target.value ? Number(ev.target.value) : null })}>
                  <option value="">Pick a step</option>
                  {stepNos.filter((n) => n !== index + 1).map((n) => <option key={n} value={n}>Step {n}</option>)}
                </Select>
              )}
            </Field>
          </div>
        )}
      </div>
      <Field label="Instruction" error={e('instruction')}>
        {(p) => <Textarea {...p} rows={2} value={step.instruction} maxLength={600} onChange={(ev) => onChange({ instruction: ev.target.value })}
          placeholder="Ask for the quantity and delivery day if they are missing" />}
      </Field>
      {(!step.action || step.action === 'tool') && <div className="grid sm:grid-cols-2 gap-3">
        <Field label="POS tool" hint={tool?.description ?? 'Leave empty for a step without a tool.'} error={e('tool')}>
          {(p) => (
            <Select {...p} value={step.tool ?? ''} onChange={(ev) => pickTool(ev.target.value)}>
              <option value="">No tool</option>
              {step.tool && !tool && tools.length > 0 && <option value={step.tool}>{step.tool} (not a POS tool: pick another)</option>}
              {tools.map((t) => <option key={t.name} value={t.name}>{t.name}{t.mutating ? ' (writes)' : ''}</option>)}
            </Select>
          )}
        </Field>
        <Field label="Needs first" hint="slots.x, customer.id, confirmation" error={e('requires')}>
          {(p) => <ChipInput {...p} value={step.requires} onChange={(v) => onChange({ requires: v })} suggestions={REQUIRE_HINTS} placeholder="slots.quantity" />}
        </Field>
      </div>}
      {argNames.length > 0 && (
        <fieldset className="space-y-2">
          <legend className="text-xs font-medium text-muted">Tool arguments: where each value comes from</legend>
          {argNames.map((a) => (
            <div key={a} className="grid grid-cols-[minmax(0,140px)_1fr] gap-2 items-center">
              <label htmlFor={`arg-${index}-${a}`} className="text-xs font-mono truncate">{a}{required.has(a) && <span className="text-danger" aria-label="required"> *</span>}</label>
              <Input id={`arg-${index}-${a}`} className="font-mono text-xs h-8" value={String(step.args_map[a] ?? '')}
                onChange={(ev) => onChange({ args_map: { ...step.args_map, [a]: ev.target.value } })}
                placeholder={`{{slots.${a}}}`} aria-invalid={required.has(a) && !String(step.args_map[a] ?? '').trim() ? true : undefined} />
            </div>
          ))}
        </fieldset>
      )}
      <div className="grid sm:grid-cols-3 gap-3">
        <Field label="On success go to" error={e('on_success')}>
          {(p) => (
            <Select {...p} value={step.on_success ?? ''} onChange={(ev) => onChange({ on_success: ev.target.value ? Number(ev.target.value) : null })}>
              <option value="">Next step</option>
              {stepNos.filter((n) => n !== index + 1).map((n) => <option key={n} value={n}>Step {n}</option>)}
            </Select>
          )}
        </Field>
        <Field label="On failure go to" error={e('on_failure')}>
          {(p) => (
            <Select {...p} value={step.on_failure ?? ''} onChange={(ev) => onChange({ on_failure: ev.target.value ? Number(ev.target.value) : null })}>
              <option value="">Explain and stop</option>
              {stepNos.filter((n) => n !== index + 1).map((n) => <option key={n} value={n}>Step {n}</option>)}
            </Select>
          )}
        </Field>
        <Field label="Then hand over to" error={e('next_intent')}>
          {(p) => (
            <Select {...p} value={step.next_intent ?? ''} onChange={(ev) => onChange({ next_intent: ev.target.value || null })}>
              <option value="">Stay in this intent</option>
              {intents.map((n) => <option key={n} value={n}>{n}</option>)}
            </Select>
          )}
        </Field>
      </div>
    </div>
  );
}
