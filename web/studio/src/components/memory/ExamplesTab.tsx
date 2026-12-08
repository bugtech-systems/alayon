'use client';
// Examples: a real customer message and the reply to it, kept for tone, style and
// templates. The agent sees them under # STYLE EXAMPLES and never quotes them as facts.
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MessageSquareQuote } from 'lucide-react';
import {
  memory, previewTemplate, templateParts, EXAMPLE_STAGES, LANGUAGES, type Example, type ExampleInput,
} from '@/lib/api/memory';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { ChipInput } from '@/components/ui/ChipInput';
import { Empty } from '@/components/ui/Empty';
import { Field } from '@/components/ui/Field';
import { Input, Textarea } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Sheet } from '@/components/ui/Sheet';
import { fieldErrors, IntentSelect, Toolbar, UsageLine, useMemoryUsage } from './shared';
import { RowActions } from './RowActions';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';

const TONES = ['warm', 'brief', 'formal', 'playful', 'apologetic', 'reassuring', 'direct'];
// Sample values for the template preview.
const SAMPLE: Record<string, string> = {
  'customer.name': 'Ana', 'customer.first_name': 'Ana', 'slots.quantity': '3', 'slots.delivery_date': 'bukas',
  'slots.contact_number': '0917XXXXXXX', 'tool.water.products.list.price_display': 'PHP 45.00',
  'tool.water.order.status.reference': 'RF-20261208-0001', 'tool.water.order.status.status': 'out for delivery',
};

export function ExamplesTab({ canEdit }: { canEdit: boolean }) {
  const [intent, setIntent] = useState('');
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<Example | 'new' | null>(null);
  const list = useQuery({
    queryKey: ['memory', 'examples', intent, q],
    queryFn: () => memory.examples({ intent: intent || undefined, q: q || undefined }),
  });
  const rows = list.data?.rows ?? [];
  const usage = useMemoryUsage(rows.map((r) => r.id));
  return (
    <div>
      <Toolbar type="examples" intent={intent} onIntent={setIntent} q={q} onQ={setQ} canEdit={canEdit}
        onAdd={() => setEditing('new')} addLabel="Add example" />
      {list.isLoading ? <Loading className="p-4" />
        : list.isError ? <LoadError what={"examples"} error={list.error} onRetry={() => list.refetch()} />
        : rows.length === 0 ? (
          <Empty icon={<MessageSquareQuote size={18} />} title="No examples yet"
            description="Save good replies here (or with Save as example in the Playground) so the agent learns the store's tone and layout." />
        ) : (
          <ul className="divide-y divide-border" aria-label="Examples">
            {rows.map((e) => (
              <li key={e.id} className="px-4 py-3 flex flex-col sm:flex-row sm:items-start gap-2">
                <button type="button" className="text-left flex-1 min-w-0 space-y-1.5" onClick={() => setEditing(e)}>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {e.intent && <Badge tone="brand" className="font-mono">{e.intent}</Badge>}
                    <Badge>{e.stage}</Badge>
                    {e.language && <Badge tone="blue">{e.language}</Badge>}
                    {e.tone.map((t) => <Badge key={t} tone="purple">{t}</Badge>)}
                    {e.template && <Badge tone="green">template</Badge>}
                    {e.is_active === false && <Badge tone="red">off</Badge>}
                  </div>
                  <p className="text-sm"><span className="text-muted-2">Customer: </span>{e.customer}</p>
                  <p className="text-sm text-muted line-clamp-2"><span className="text-muted-2">Reply: </span>{e.reply}</p>
                  <UsageLine usage={usage[e.id]} weighted />
                </button>
                <RowActions type="examples" id={e.id} active={e.is_active !== false} canEdit={canEdit} />
              </li>
            ))}
          </ul>
        )}
      {editing && (
        <ExampleEditor key={editing === 'new' ? 'new' : editing.id} record={editing === 'new' ? null : editing}
          canEdit={canEdit} onClose={() => setEditing(null)} defaultIntent={intent} />
      )}
    </div>
  );
}

function ExampleEditor({ record, canEdit, onClose, defaultIntent }: {
  record: Example | null; canEdit: boolean; onClose: () => void; defaultIntent: string;
}) {
  const qc = useQueryClient();
  const [form, setForm] = useState<ExampleInput>({
    intent: record?.intent ?? defaultIntent,
    stage: (record?.stage as ExampleInput['stage']) ?? 'respond',
    language: (record?.language as ExampleInput['language']) ?? 'taglish',
    customer: record?.customer ?? '',
    reply: record?.reply ?? '',
    template: record?.template ?? null,
    tone: record?.tone ?? [],
    quality: record?.quality ?? 1,
  });
  const set = <K extends keyof ExampleInput>(k: K, v: ExampleInput[K]) => setForm((f) => ({ ...f, [k]: v }));
  const parts = useMemo(() => templateParts(form.template ?? ''), [form.template]);
  const save = useMutation({
    mutationFn: () => memory.saveExample({ ...form, template: form.template?.trim() || null }, record?.id),
    onSuccess: async () => { await qc.invalidateQueries({ queryKey: ['memory'] }); onClose(); },
  });
  const errs = save.isError ? fieldErrors(save.error) : { byPath: {}, message: '' };
  const ready = form.intent && form.customer.trim() && form.reply.trim() && parts.unknown.length === 0;

  return (
    <Sheet open wide onClose={onClose} title={record ? 'Edit example' : 'New example'}
      description="Shown to the agent as tone and wording only. Facts and prices in it are never repeated as true."
      footer={<>
        <FormStatus className="mr-auto" error={save.isError ? errs.message : null} />
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        {canEdit && <Button onClick={() => save.mutate()} disabled={!ready || save.isPending}>{save.isPending ? 'Saving…' : 'Save example'}</Button>}
      </>}>
      <fieldset disabled={!canEdit} className="space-y-4">
        <div className="grid sm:grid-cols-3 gap-4">
          <Field label="Intent" error={errs.byPath.intent}>
            {(p) => <IntentSelect {...p} value={form.intent} onChange={(v) => set('intent', v)} />}
          </Field>
          <Field label="Stage" hint="Where in the conversation this reply fits." error={errs.byPath.stage}>
            {(p) => (
              <Select {...p} value={form.stage} onChange={(e) => set('stage', e.target.value as ExampleInput['stage'])}>
                {EXAMPLE_STAGES.map((s) => <option key={s} value={s}>{s}</option>)}
              </Select>
            )}
          </Field>
          <Field label="Language" error={errs.byPath.language}>
            {(p) => (
              <Select {...p} value={form.language} onChange={(e) => set('language', e.target.value as ExampleInput['language'])}>
                {LANGUAGES.map((s) => <option key={s} value={s}>{s}</option>)}
              </Select>
            )}
          </Field>
        </div>
        <Field label="Customer says" error={errs.byPath.customer}>
          {(p) => <Textarea {...p} rows={2} value={form.customer} maxLength={600} onChange={(e) => set('customer', e.target.value)} />}
        </Field>
        <Field label="Reply" hint="A reply you would be happy for the agent to sound like." error={errs.byPath.reply}>
          {(p) => <Textarea {...p} rows={4} value={form.reply} maxLength={1200} onChange={(e) => set('reply', e.target.value)} />}
        </Field>
        <Field label="Template (optional)"
          hint="The reply with its live parts as placeholders: {{slots.quantity}}, {{tool.water.order.status.reference}}, {{customer.name}}."
          error={errs.byPath.template ?? (parts.unknown.length ? `Unknown placeholder {{${parts.unknown[0]}}}` : null)}>
          {(p) => <Textarea {...p} rows={3} className="font-mono text-xs" value={form.template ?? ''} maxLength={1200} onChange={(e) => set('template', e.target.value || null)} />}
        </Field>
        {form.template && (
          <div className="rounded-lg border border-border bg-surface-2 p-3 space-y-1.5" aria-live="polite">
            <div className="text-[11px] uppercase tracking-wide text-muted-2">Preview with sample values</div>
            <p className="text-sm whitespace-pre-wrap">{previewTemplate(form.template, SAMPLE)}</p>
            {parts.placeholders.length > 0 && (
              <div className="flex flex-wrap gap-1">{parts.placeholders.map((ph) => <Badge key={ph} className="font-mono">{ph}</Badge>)}</div>
            )}
          </div>
        )}
        <Field label="Tone" error={errs.byPath.tone}>
          {(p) => <ChipInput {...p} value={form.tone} onChange={(v) => set('tone', v)} suggestions={TONES} max={8} placeholder="warm, brief…" />}
        </Field>
        <Field label="Quality" hint="1 is a model reply; lower values are used less often." error={errs.byPath.quality}>
          {(p) => <Input {...p} type="number" min={0} max={1} step={0.1} value={form.quality} onChange={(e) => set('quality', Math.min(1, Math.max(0, Number(e.target.value) || 0)))} />}
        </Field>
      </fieldset>
    </Sheet>
  );
}
