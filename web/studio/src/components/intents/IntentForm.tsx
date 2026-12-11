'use client';
// The full intent editor: basics, slots, tools, replies, flow, examples and versions.
// "Check" runs the API's own intent checks (api/src/intents/draft.js) and shows each
// problem on its tab; saving stores a new version (the API snapshots the old one).
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, History, RotateCcw, ShieldCheck, Trash2, Wand2 } from 'lucide-react';
import {
  examplesOf, intentsApi, slotsOf, toolArgs,
  type IntentCheck, type IntentRow, type SlotDef, type ToolSpec,
} from '@/lib/api/studio';
import { ApiError } from '@/lib/api/client';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { ChipInput } from '@/components/ui/ChipInput';
import { Field } from '@/components/ui/Field';
import { Input, Textarea } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Tabs } from '@/components/ui/Tabs';
import { SlotsEditor } from './SlotsEditor';
import { cn } from '@/lib/cn';
import { Loading, LoadError } from '@/components/ui/State';

// An Intent keeps its tool arguments in the one syntax ({{slots.quantity}}); the form picks slot names.
const SLOT_REF = /^\{\{\s*slots\.([a-z0-9_]+)\s*\}\}$/i;
const argSlots = (map: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(map).map(([arg, v]) => [arg, SLOT_REF.exec(String(v ?? '').trim())?.[1] ?? String(v ?? '')]));
const argRefs = (map: Record<string, string>) =>
  Object.fromEntries(Object.entries(map).map(([arg, v]) => [arg, /^[a-z][a-z0-9_]*$/i.test(v) ? `{{slots.${v}}}` : v]));

export type IntentFormState = {
  name: string; title: string; description: string; scope: string; priority: number;
  flow_mode: 'guided' | 'open'; is_terminal: boolean; is_active: boolean;
  confidence_threshold: string; temperature: string; model_name: string;
  slots: SlotDef[];
  tool_name: string; tool_names: string[]; tool_payload_map: Record<string, string>;
  confirmation_required: boolean; confirmation_template: string;
  system_prompt: string; response_template: string; exit_prompt: string; fallback_intent: string; fallback_message: string;
  next_intents: string[]; complete_into: string; reply_template: string;
  examples: string[];
};

type TabKey = 'basics' | 'slots' | 'tools' | 'replies' | 'flow' | 'examples' | 'versions';
const TAB_OF: Record<string, TabKey> = {
  name: 'basics', title: 'basics', description: 'basics', scope: 'basics', priority: 'basics', flow_mode: 'basics', confidence_threshold: 'basics',
  slot_schema: 'slots', tool_name: 'tools', tool_payload_map: 'tools', requires_tool: 'tools', confirmation_required: 'tools', confirmation_template: 'tools',
  response_template: 'replies', fallback_message: 'replies', next_intents: 'flow', is_terminal: 'flow', examples: 'examples',
};
const humanize = (n: string) => n.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

// Answer templates take plain placeholders only; the API refuses the rest (responsePlan.js).
const SECTION_OR_FILTER = /\{\{\s*[#^/]|\{\{[^}]*\|[^}]*\}\}|\{\{\s*\.\s*\}\}/;
export function replyTemplateError(template: string): string | null {
  return SECTION_OR_FILTER.test(template)
    ? 'Use plain placeholders only, such as {{did}}, {{found}} and {{answer}}. Remove sections ({{#…}}, {{^…}}, {{/…}}), filters (| join) and {{.}}.'
    : null;
}
class TemplateError extends Error {}

export function formFromRow(row: IntentRow | null): IntentFormState {
  const m = (row?.metadata ?? {}) as Record<string, unknown>;
  return {
    name: row?.name ?? '',
    title: String(m.title ?? (row ? humanize(row.name) : '')),
    description: row?.description ?? '',
    scope: row?.scope ?? 'general',
    priority: Number(row?.priority ?? 50),
    flow_mode: row?.flow_mode === 'open' ? 'open' : 'guided',
    is_terminal: Boolean(row?.is_terminal),
    is_active: row ? row.is_active : true,
    confidence_threshold: row?.confidence_threshold != null ? String(Number(row.confidence_threshold)) : '0.55',
    temperature: row?.temperature != null ? String(Number(row.temperature)) : '',
    model_name: row?.model_name ?? '',
    slots: slotsOf(row?.slot_schema),
    tool_name: row?.tool_name ?? '',
    tool_names: Array.isArray(m.tool_names) ? (m.tool_names as string[]) : [],
    tool_payload_map: row?.tool_payload_map && typeof row.tool_payload_map === 'object' ? argSlots(row.tool_payload_map as Record<string, unknown>) : {},
    confirmation_required: Boolean(row?.confirmation_required),
    confirmation_template: row?.confirmation_template ?? '',
    system_prompt: row?.system_prompt ?? '',
    response_template: row?.response_template ?? '',
    exit_prompt: row?.exit_prompt ?? '',
    fallback_intent: row?.fallback_intent ?? '',
    fallback_message: row?.fallback_message ?? '',
    next_intents: row?.next_intents ?? [],
    complete_into: typeof m.complete_into === 'string' ? m.complete_into : '',
    reply_template: typeof m.reply_template === 'string' ? m.reply_template : '',
    examples: examplesOf(row?.examples),
  };
}

const nul = (s: string) => (s.trim() === '' ? null : s.trim());

/** The body /intents accepts, with metadata merged onto what the row already had. */
export function rowFromForm(f: IntentFormState, row: IntentRow | null): Partial<IntentRow> {
  const meta = { ...(row?.metadata ?? {}) } as Record<string, unknown>;
  meta.title = f.title.trim() || humanize(f.name);
  meta.tool_names = f.tool_names;
  if (f.complete_into) meta.complete_into = f.complete_into; else delete meta.complete_into;
  if (f.reply_template.trim()) meta.reply_template = f.reply_template; else delete meta.reply_template;
  return {
    name: f.name.trim(),
    description: f.description.trim(),
    scope: f.scope.trim() || 'general',
    priority: f.priority,
    flow_mode: f.flow_mode,
    is_terminal: f.is_terminal,
    is_active: f.is_active,
    confidence_threshold: f.confidence_threshold === '' ? null : Number(f.confidence_threshold),
    temperature: f.temperature === '' ? null : Number(f.temperature),
    model_name: nul(f.model_name),
    slot_schema: f.slots,
    tool_name: nul(f.tool_name),
    requires_tool: Boolean(f.tool_name),
    tool_payload_map: f.tool_name ? argRefs(f.tool_payload_map) : {},
    confirmation_required: f.confirmation_required,
    confirmation_template: nul(f.confirmation_template),
    system_prompt: nul(f.system_prompt),
    response_template: nul(f.response_template),
    exit_prompt: nul(f.exit_prompt),
    fallback_intent: nul(f.fallback_intent),
    fallback_message: nul(f.fallback_message),
    next_intents: f.next_intents,
    examples: f.examples,
    metadata: meta,
  };
}

/** The IntentDraft shape /intents/check validates. */
export function draftFromForm(f: IntentFormState) {
  return {
    name: f.name.trim(), title: f.title.trim() || humanize(f.name), description: f.description.trim(), scope: f.scope.trim() || 'general',
    flow_mode: f.flow_mode, priority: Math.min(100, Math.max(0, f.priority)),
    confidence_threshold: f.confidence_threshold === '' ? null : Number(f.confidence_threshold),
    examples: f.examples, slot_schema: f.slots, tool_name: nul(f.tool_name), tool_payload_map: f.tool_name ? argRefs(f.tool_payload_map) : {},
    requires_tool: Boolean(f.tool_name), confirmation_required: f.confirmation_required, confirmation_template: nul(f.confirmation_template),
    response_template: nul(f.response_template), fallback_message: nul(f.fallback_message), next_intents: f.next_intents, is_terminal: f.is_terminal,
  };
}

/**
 * A model draft for a new intent (POST /learning/proposals/:id/draft): its values prefill
 * the form, its checks show on each tab, and the tabs it filled carry a "drafted" mark.
 * submit replaces Create (a proposal is approved instead of creating a plain intent).
 */
export type IntentDraftSeed = {
  form: Partial<IntentFormState>;
  checks: IntentCheck[];
  generated: string[];
  submit: { label: string; run: (draft: ReturnType<typeof draftFromForm>) => Promise<unknown> };
};

export function IntentForm({
  row, tools, intentNames, scopes, models, canEdit, canRestore, onSaved, onDeleted, seed,
}: {
  seed?: IntentDraftSeed;
  row: IntentRow | null;
  tools: ToolSpec[];
  intentNames: string[];
  scopes: string[];
  models: string[];
  canEdit: boolean;
  canRestore: boolean;
  onSaved: (name: string) => void;
  onDeleted: () => void;
}) {
  const qc = useQueryClient();
  const [f, setF] = useState<IntentFormState>(() => ({ ...formFromRow(row), ...(seed?.form ?? {}) }));
  const [tab, setTab] = useState<TabKey>('basics');
  const [checks, setChecks] = useState<IntentCheck[] | null>(seed?.checks ?? null);
  const drafted = useMemo(() => new Set((seed?.generated ?? []).map((k) => TAB_OF[k] ?? 'basics')), [seed]);
  const [message, setMessage] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const isNew = !row;
  const set = (patch: Partial<IntentFormState>) => { setF((v) => ({ ...v, ...patch })); setMessage(null); };

  const toolByName = useMemo(() => new Map(tools.map((t) => [t.name, t])), [tools]);
  const tool = f.tool_name ? toolByName.get(f.tool_name) : undefined;
  const args = toolArgs(tool);
  const writes = Boolean(tool?.mutating);
  const slotNames = f.slots.map((s) => s.name).filter(Boolean);
  const mappedArgs = useMemo(() => {
    const m: Record<string, string[]> = {};
    for (const [arg, slot] of Object.entries(f.tool_payload_map)) (m[slot] ??= []).push(arg);
    return m;
  }, [f.tool_payload_map]);
  const byTab = useMemo(() => {
    const m: Partial<Record<TabKey, IntentCheck[]>> = {};
    for (const c of checks ?? []) { const t = TAB_OF[c.path.split('.')[0]] ?? 'basics'; (m[t] ??= []).push(c); }
    return m;
  }, [checks]);

  const check = useMutation({
    mutationFn: () => intentsApi.check(draftFromForm(f), row?.name ?? null),
    onSuccess: (r) => {
      setChecks(r.checks);
      setMessage(r.valid ? { tone: 'ok', text: r.checks.length ? 'Usable, with the notes shown on each tab.' : 'All checks pass.' } : { tone: 'err', text: 'Fix the errors before saving.' });
    },
    onError: (e) => setMessage({ tone: 'err', text: e instanceof ApiError ? e.message : 'Could not check the intent' }),
  });

  const save = useMutation({
    mutationFn: async () => {
      const templateError = replyTemplateError(f.reply_template);
      if (templateError) { setTab('replies'); throw new TemplateError(`Answer template: ${templateError}`); }
      if (seed) return seed.submit.run(draftFromForm(f));
      const body = rowFromForm(f, row);
      return isNew ? intentsApi.create(body) : intentsApi.update(row.id, body);
    },
    onSuccess: async () => {
      await Promise.all([qc.invalidateQueries({ queryKey: ['intent-catalog'] }), qc.invalidateQueries({ queryKey: ['pg-intents'] }), qc.invalidateQueries({ queryKey: ['intent-versions'] })]);
      setMessage({ tone: 'ok', text: seed ? 'Approved. The eval gate checks it against past messages before it stays live.' : isNew ? 'Intent created. The agent can use it within a minute.' : 'Saved as a new version. The agent uses it within a minute.' });
      onSaved(f.name.trim());
    },
    onError: (e) => setMessage({ tone: 'err', text: e instanceof ApiError || e instanceof TemplateError ? e.message : 'Could not save the intent' }),
  });

  const remove = useMutation({
    mutationFn: () => intentsApi.remove(row!.id),
    onSuccess: async () => { await qc.invalidateQueries({ queryKey: ['intent-catalog'] }); onDeleted(); },
    onError: (e) => setMessage({ tone: 'err', text: e instanceof ApiError ? e.message : 'Could not delete the intent' }),
  });

  function pickTool(name: string) {
    const t = toolByName.get(name);
    const map: Record<string, string> = {};
    for (const a of toolArgs(t)) if (slotNames.includes(a)) map[a] = a;
    set({ tool_name: name, tool_payload_map: map, confirmation_required: t?.mutating ? true : f.confirmation_required, tool_names: name && !f.tool_names.includes(name) ? [name, ...f.tool_names] : f.tool_names });
  }

  const badge = (k: TabKey) => {
    const list = byTab[k];
    if (!list?.length) return drafted.has(k) ? <span className="ml-1 text-[9px] text-purple" aria-label="drafted by the model">✦</span> : undefined;
    const err = list.some((c) => c.level === 'error');
    return <span className={cn('ml-1 h-1.5 w-1.5 rounded-full', err ? 'bg-danger' : 'bg-warning')} aria-label={err ? 'has errors' : 'has notes'} />;
  };

  const ro = !canEdit;
  return (
    <form className="flex flex-col min-h-0 h-full" onSubmit={(e) => { e.preventDefault(); if (canEdit && !save.isPending) save.mutate(); }}>
      <div className="flex flex-wrap items-center gap-2 px-4 py-3 border-b border-border">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold font-mono truncate">{isNew ? 'New intent' : row.name}</h2>
          <p className="text-[11px] text-muted truncate">
            {seed ? 'Drafted by the model from the proposal: tabs marked ✦ were filled in. Review, Check, then approve.' : isNew ? 'Fill in the basics, slots and tools, then Check and Create.' : `v${row.version ?? 1} · ${f.scope} · ${f.is_active ? 'available to the agent' : 'switched off'}`}
          </p>
        </div>
        {writes && <Badge tone="yellow"><ShieldCheck size={11} /> writes to POS, asks first</Badge>}
        {canEdit && <Button type="button" size="sm" variant="secondary" onClick={() => check.mutate()} disabled={check.isPending}><Wand2 size={13} />{check.isPending ? 'Checking…' : 'Check'}</Button>}
        {canEdit && <Button type="submit" size="sm" disabled={save.isPending || !f.name.trim()}>{save.isPending ? 'Saving…' : seed ? seed.submit.label : isNew ? 'Create' : 'Save'}</Button>}
      </div>
      {message && (
        <p role={message.tone === 'err' ? 'alert' : 'status'} className={cn('px-4 py-2 text-xs border-b border-border', message.tone === 'err' ? 'text-danger' : 'text-success')}>{message.text}</p>
      )}

      <Tabs<TabKey> className="flex-1" value={tab} onChange={setTab} tabs={[
        { key: 'basics', label: 'Basics', badge: badge('basics') },
        { key: 'slots', label: `Slots (${f.slots.length})`, badge: badge('slots') },
        { key: 'tools', label: 'Tools', badge: badge('tools') },
        { key: 'replies', label: 'Replies', badge: badge('replies') },
        { key: 'flow', label: 'Flow', badge: badge('flow') },
        { key: 'examples', label: `Examples (${f.examples.length})`, badge: badge('examples') },
        ...(isNew ? [] : [{ key: 'versions' as TabKey, label: 'Versions' }]),
      ]}>
        <div className="p-4 space-y-4">
          <Checks list={byTab[tab]} />
          {tab === 'basics' && (
            <fieldset disabled={ro} className="grid gap-3 sm:grid-cols-2">
              <Field label="Name" hint="lowercase_with_underscores; the agent and reports use it">
                {(p) => <Input {...p} className="font-mono" value={f.name} disabled={!isNew} onChange={(e) => set({ name: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })} placeholder="order_create" required />}
              </Field>
              <Field label="Title">{(p) => <Input {...p} value={f.title} onChange={(e) => set({ title: e.target.value })} placeholder="Place an order" />}</Field>
              <div className="sm:col-span-2">
                <Field label="When it applies" hint="The classifier reads this: describe what the customer wants, not how to answer.">
                  {(p) => <Textarea {...p} rows={3} value={f.description} maxLength={500} onChange={(e) => set({ description: e.target.value })} />}
                </Field>
              </div>
              <Field label="Scope">
                {(p) => (
                  <>
                    <Input {...p} list="intent-scopes" value={f.scope} onChange={(e) => set({ scope: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })} />
                    <datalist id="intent-scopes">{scopes.map((s) => <option key={s} value={s} />)}</datalist>
                  </>
                )}
              </Field>
              <Field label="Priority" hint="0–100; higher wins a tie">{(p) => <Input {...p} type="number" min={0} max={100} value={f.priority} onChange={(e) => set({ priority: Number(e.target.value) })} />}</Field>
              <Field label="Confidence threshold" hint="Below this the agent asks to clarify (Strict mode raises it)">
                {(p) => <Input {...p} type="number" min={0} max={1} step={0.05} value={f.confidence_threshold} onChange={(e) => set({ confidence_threshold: e.target.value })} />}
              </Field>
              {/* Models and creativity are set per store (Models and tools; Playground › Agent › Profile).
                  An intent that still carries its own is shown so the override can be cleared. */}
              {row?.model_name && (
                <div className="sm:col-span-2 rounded-lg border border-warning/40 bg-warning/5 p-3 space-y-2">
                  <p className="text-xs text-warning">This intent names its own model, used only for a role Models and tools leaves empty. Choose Store default to remove it.</p>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Model (override)" hint="Store default: Models and tools">
                      {(p) => (
                        <Select {...p} value={f.model_name} onChange={(e) => set({ model_name: e.target.value })}>
                          <option value="">Store default</option>
                          {[...new Set([f.model_name, ...models].filter(Boolean))].map((m) => <option key={m} value={m}>{m}</option>)}
                        </Select>
                      )}
                    </Field>
                  </div>
                </div>
              )}
              <Field label="Conversation style" hint="Guided keeps the customer on this flow; Open lets any intent take over">
                {(p) => (
                  <Select {...p} value={f.flow_mode} onChange={(e) => set({ flow_mode: e.target.value as 'guided' | 'open' })}>
                    <option value="guided">Guided</option><option value="open">Open</option>
                  </Select>
                )}
              </Field>
              <label className="flex items-center gap-2 text-sm sm:col-span-2">
                <input type="checkbox" checked={f.is_active} onChange={(e) => set({ is_active: e.target.checked })} /> Available to the agent
              </label>
            </fieldset>
          )}

          {tab === 'slots' && <SlotsEditor value={f.slots} onChange={(slots) => set({ slots })} readOnly={ro} mappedArgs={mappedArgs} />}

          {tab === 'tools' && (
            <fieldset disabled={ro} className="space-y-4">
              <Field label="Main POS tool" hint="Runs when every required slot is known. Write tools always ask the customer first.">
                {(p) => (
                  <Select {...p} value={f.tool_name} onChange={(e) => pickTool(e.target.value)}>
                    <option value="">No tool (answer from knowledge)</option>
                    {tools.map((t) => <option key={t.name} value={t.name}>{t.name}{t.mutating ? '  (writes)' : ''}</option>)}
                  </Select>
                )}
              </Field>
              {tool && (
                <div className="rounded-lg border border-border p-3 space-y-3">
                  <p className="text-xs text-muted">{tool.description}</p>
                  <div>
                    <div className="micro mb-1.5">Arguments ← slots</div>
                    {args.length === 0 && <p className="text-xs text-muted">This tool takes no arguments.</p>}
                    <div className="grid gap-2">
                      {args.map((a) => (
                        <label key={a} className="grid grid-cols-[minmax(120px,auto)_1fr] items-center gap-2 text-xs">
                          <span className="font-mono">{a}{tool.requires.includes(a) && <span className="text-danger" aria-label="required"> *</span>}</span>
                          <Select className="h-8 text-xs" value={f.tool_payload_map[a] ?? ''} onChange={(e) => {
                            const next = { ...f.tool_payload_map };
                            if (e.target.value) next[a] = e.target.value; else delete next[a];
                            set({ tool_payload_map: next });
                          }}>
                            <option value="">{['contact_number', 'customer_id'].includes(a) ? 'from the customer (automatic)' : 'not set'}</option>
                            {slotNames.map((s) => <option key={s} value={s}>slot: {s}</option>)}
                          </Select>
                        </label>
                      ))}
                    </div>
                  </div>
                </div>
              )}
              <Field label="Other tools the agent may call here" hint="Read tools for context, such as the product list before a quote">
                {(p) => <ChipInput {...p} value={f.tool_names} onChange={(tool_names) => set({ tool_names })} suggestions={tools.map((t) => t.name)} placeholder="product_informations" />}
              </Field>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={f.confirmation_required || writes} disabled={writes} onChange={(e) => set({ confirmation_required: e.target.checked })} />
                Ask the customer to confirm before the tool runs{writes && <span className="text-xs text-muted">(always on for write tools)</span>}
              </label>
              {tool && !writes && f.confirmation_required && (
                <p className="text-xs text-muted">{tool.name} only reads, so the agent runs it without asking. Confirmation applies to tools that change POS data.</p>
              )}
              {(f.confirmation_required || writes) && (
                <Field label="Confirmation question" hint="Placeholders: {{slots.quantity}}. Prices and totals come from the POS quote, never from here.">
                  {(p) => <Textarea {...p} rows={2} value={f.confirmation_template} onChange={(e) => set({ confirmation_template: e.target.value })} placeholder="Itutuloy ko na po ba ang order na {{slots.quantity}} galon?" />}
                </Field>
              )}
            </fieldset>
          )}

          {tab === 'replies' && (
            <fieldset disabled={ro} className="space-y-3">
              <Field label="Instructions for the reply" hint="How to answer for this intent: what to say, what never to promise">
                {(p) => <Textarea {...p} rows={4} value={f.system_prompt} onChange={(e) => set({ system_prompt: e.target.value })} />}
              </Field>
              <Field label="Reply guidance for the model (optional)" hint="Describes the shape of the reply to the model. Placeholders: {{slots.x}}, {{tool.x}}, {{customer.name}}">
                {(p) => <Textarea {...p} rows={3} value={f.response_template} onChange={(e) => set({ response_template: e.target.value })} />}
              </Field>
              <Field label="Answer template (optional)" error={replyTemplateError(f.reply_template)} hint={"Filled in by the agent after every answer: {{did}} what it did, {{found}} the checked tool results (one line each), {{answer}} its reply, {{next}} follow-ups, {{customer.name}} and {{slots.x}}. Plain placeholders only. Questions and confirmations keep the model's wording."}>
                {(p) => <Textarea {...p} rows={4} className="font-mono text-xs" value={f.reply_template} placeholder={'{{did}}.\n{{found}}\n{{answer}}'} onChange={(e) => set({ reply_template: e.target.value })} />}
              </Field>
              <Field label="When the agent cannot help (fallback message)">
                {(p) => <Textarea {...p} rows={2} value={f.fallback_message} onChange={(e) => set({ fallback_message: e.target.value })} />}
              </Field>
              <Field label="Closing line when the flow ends (exit prompt)">
                {(p) => <Input {...p} value={f.exit_prompt} onChange={(e) => set({ exit_prompt: e.target.value })} />}
              </Field>
            </fieldset>
          )}

          {tab === 'flow' && (
            <fieldset disabled={ro} className="space-y-3">
              <Field label="Next intents" hint="What the customer may ask next. The agent predicts from these and keeps guided flows on track.">
                {(p) => <ChipInput {...p} value={f.next_intents} onChange={(next_intents) => set({ next_intents })} suggestions={intentNames.filter((n) => n !== f.name)} placeholder="order_create" />}
              </Field>
              <Field label="Becomes this intent when complete" hint="e.g. a quote that turns into the order once every slot is known and the customer says they want to order">
                {(p) => (
                  <Select {...p} value={f.complete_into} onChange={(e) => set({ complete_into: e.target.value })}>
                    <option value="">—</option>
                    {intentNames.filter((n) => n !== f.name).map((n) => <option key={n} value={n}>{n}</option>)}
                  </Select>
                )}
              </Field>
              <Field label="If unsure, hand over to">
                {(p) => (
                  <Select {...p} value={f.fallback_intent} onChange={(e) => set({ fallback_intent: e.target.value })}>
                    <option value="">Store default</option>
                    {intentNames.filter((n) => n !== f.name).map((n) => <option key={n} value={n}>{n}</option>)}
                  </Select>
                )}
              </Field>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={f.is_terminal} onChange={(e) => set({ is_terminal: e.target.checked })} /> Ends the conversation flow
              </label>
            </fieldset>
          )}

          {tab === 'examples' && (
            <div className="space-y-2">
              <p className="text-xs text-muted">Messages customers send for this intent, one per line. Add at least 3, in the languages your customers use.</p>
              <Textarea aria-label="Example messages" rows={14} disabled={ro} value={f.examples.join('\n')}
                onChange={(e) => set({ examples: e.target.value.split('\n').map((x) => x.replace(/\s+$/, '')).filter((x, i, a) => x || i === a.length - 1) })} />
            </div>
          )}

          {tab === 'versions' && row && <Versions name={row.name} canRestore={canRestore} onRestored={() => { setMessage({ tone: 'ok', text: 'Version restored. Reload the intent to edit it.' }); }} />}

          {!isNew && canEdit && tab === 'basics' && (
            <div className="pt-2 border-t border-border">
              <Button type="button" size="sm" variant="ghost" className="text-danger" disabled={remove.isPending}
                onClick={() => { if (window.confirm(`Delete ${row.name}? The agent stops using it. You can restore it from the API's deleted intents.`)) remove.mutate(); }}>
                <Trash2 size={13} /> Delete intent
              </Button>
            </div>
          )}
        </div>
      </Tabs>
    </form>
  );
}

function Checks({ list }: { list?: IntentCheck[] }) {
  if (!list?.length) return null;
  return (
    <ul className="space-y-1" aria-label="Check results">
      {list.map((c, i) => (
        <li key={i} className={cn('flex items-start gap-2 rounded-md px-2.5 py-1.5 text-xs border',
          c.level === 'error' ? 'border-danger/30 bg-danger/10 text-danger' : c.level === 'warning' ? 'border-warning/30 bg-warning/10 text-warning' : 'border-info/30 bg-info/10 text-info')}>
          {c.level === 'fixed' ? <CheckCircle2 size={13} className="shrink-0 mt-px" /> : <AlertTriangle size={13} className="shrink-0 mt-px" />}
          <span><span className="font-mono opacity-70">{c.path}</span> {c.message}</span>
        </li>
      ))}
    </ul>
  );
}

function Versions({ name, canRestore, onRestored }: { name: string; canRestore: boolean; onRestored: () => void }) {
  const qc = useQueryClient();
  const versions = useQuery({ queryKey: ['intent-versions', name], queryFn: () => intentsApi.versions(name) });
  const restore = useMutation({
    mutationFn: (id: string) => intentsApi.restore(name, id),
    onSuccess: async () => { await qc.invalidateQueries({ queryKey: ['intent-catalog'] }); await versions.refetch(); onRestored(); },
  });
  const rows = versions.data?.rows ?? [];
  if (versions.isLoading) return <Loading rows={2} />;
  if (versions.error) return <LoadError what="versions" error={versions.error} onRetry={() => versions.refetch()} className="p-0" />;
  if (!rows.length) return <p className="text-xs text-muted">No earlier versions yet. Each save keeps the previous version here.</p>;
  return (
    <ul className="divide-y divide-border rounded-lg border border-border">
      {rows.map((v) => (
        <li key={v.id} className="flex items-center gap-3 px-3 py-2 text-xs">
          <History size={13} className="text-muted" />
          <span className="font-mono">v{v.version}</span>
          <span className="text-muted truncate flex-1">{v.reason || 'edited'}{v.created_by ? ` · ${v.created_by}` : ''} · {new Date(Number(v.created_at)).toLocaleString()}</span>
          {canRestore && (
            <Button type="button" size="sm" variant="ghost" disabled={restore.isPending} onClick={() => { if (window.confirm(`Put ${name} back to v${v.version}?`)) restore.mutate(v.id); }}>
              <RotateCcw size={12} /> Restore
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}
