'use client';
// Knowledge: one verified fact per record, with where it came from and when it holds.
// Prices, balances and stock are refused: the POS serves those live.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, BookOpenText } from 'lucide-react';
import { memory, liveNumberIn, KNOWLEDGE_SOURCES, type Knowledge, type KnowledgeInput } from '@/lib/api/memory';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { ChipInput } from '@/components/ui/ChipInput';
import { Empty } from '@/components/ui/Empty';
import { Field } from '@/components/ui/Field';
import { Input, Textarea } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Sheet } from '@/components/ui/Sheet';
import { fieldErrors, Toolbar, UsageLine, useIntentNames, useMemoryUsage } from './shared';
import { RowActions } from './RowActions';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';

const day = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString().slice(0, 10) : '');
const toMs = (d: string) => (d ? Date.parse(`${d}T00:00:00+08:00`) : null);

export function KnowledgeTab({ canEdit }: { canEdit: boolean }) {
  const [intent, setIntent] = useState('');
  const [q, setQ] = useState('');
  const [review, setReview] = useState(false);
  const [editing, setEditing] = useState<Knowledge | 'new' | null>(null);
  const list = useQuery({
    queryKey: ['memory', 'knowledge', intent, q, review],
    queryFn: () => memory.knowledge({ intent: intent || undefined, q: q || undefined, needs_review: review || undefined }),
  });
  const rows = list.data?.rows ?? [];
  const usage = useMemoryUsage(rows.map((r) => r.id));

  return (
    <div>
      <Toolbar type="knowledge" intent={intent} onIntent={setIntent} q={q} onQ={setQ} canEdit={canEdit}
        onAdd={() => setEditing('new')} addLabel="Add fact"
        extra={
          <label className="inline-flex items-center gap-2 text-xs text-muted h-9">
            <input type="checkbox" checked={review} onChange={(e) => setReview(e.target.checked)} /> Needs review only
          </label>
        } />
      {list.isLoading ? <Loading className="p-4" />
        : list.isError ? <LoadError what={"knowledge"} error={list.error} onRetry={() => list.refetch()} />
        : rows.length === 0 ? (
          <Empty icon={<BookOpenText size={18} />} title="No facts yet"
            description="Add store facts and policies the agent may state: hours, delivery areas, payment methods, rules. Prices and balances come from the POS." />
        ) : (
          <ul className="divide-y divide-border" aria-label="Facts">
            {rows.map((k) => (
              <li key={k.id} className="px-4 py-3 flex flex-col sm:flex-row sm:items-start gap-2">
                <button type="button" className="text-left flex-1 min-w-0" onClick={() => setEditing(k)}>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-medium">{k.subject}</span>
                    <Badge>{k.source}</Badge>
                    {k.scope && k.scope !== 'general' && <Badge tone="blue">{k.scope}</Badge>}
                    {k.intents.map((i) => <Badge key={i} tone="brand" className="font-mono">{i}</Badge>)}
                    {k.needs_review && <Badge tone="yellow">needs review</Badge>}
                    {k.is_active === false && <Badge tone="red">off</Badge>}
                    {k.valid_until && <Badge tone="purple">until {day(k.valid_until)}</Badge>}
                  </div>
                  <p className="text-sm text-muted mt-1 break-words">{k.fact}</p>
                  <UsageLine usage={usage[k.id]} />
                </button>
                <RowActions type="knowledge" id={k.id} active={k.is_active !== false} canEdit={canEdit} />
              </li>
            ))}
          </ul>
        )}
      {editing && (
        <KnowledgeEditor key={editing === 'new' ? 'new' : editing.id} record={editing === 'new' ? null : editing}
          canEdit={canEdit} onClose={() => setEditing(null)} />
      )}
    </div>
  );
}

function KnowledgeEditor({ record, canEdit, onClose }: { record: Knowledge | null; canEdit: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const { names } = useIntentNames();
  const [form, setForm] = useState<KnowledgeInput>({
    subject: record?.subject ?? '',
    fact: record?.fact ?? '',
    scope: record?.scope ?? 'general',
    intents: record?.intents ?? [],
    source: (record?.source as KnowledgeInput['source']) ?? 'manual',
    valid_from: record?.valid_from ?? null,
    valid_until: record?.valid_until ?? null,
    verified_by: record?.verified_by ?? null,
  });
  const set = <K extends keyof KnowledgeInput>(k: K, v: KnowledgeInput[K]) => setForm((f) => ({ ...f, [k]: v }));
  const live = liveNumberIn(form.fact);
  const save = useMutation({
    mutationFn: () => memory.saveKnowledge(form, record?.id),
    onSuccess: async () => { await qc.invalidateQueries({ queryKey: ['memory'] }); onClose(); },
  });
  const errs = save.isError ? fieldErrors(save.error) : { byPath: {}, message: '' };
  const ready = form.subject.trim() && form.fact.trim() && !live;

  return (
    <Sheet open onClose={onClose} title={record ? 'Edit fact' : 'New fact'}
      description="One statement the agent may say as true. It is shown to the agent with its id under # FACTS."
      footer={<>
        <FormStatus className="mr-auto" error={save.isError ? errs.message : null} />
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        {canEdit && <Button onClick={() => save.mutate()} disabled={!ready || save.isPending}>{save.isPending ? 'Saving…' : 'Save fact'}</Button>}
      </>}>
      <fieldset disabled={!canEdit} className="space-y-4">
        <Field label="Subject" hint="A short label: Delivery days, Payment methods, Container deposit policy." error={errs.byPath.subject}>
          {(p) => <Input {...p} value={form.subject} maxLength={120} onChange={(e) => set('subject', e.target.value)} />}
        </Field>
        <Field label="Fact" hint="One statement. No prices, balances or stock counts." error={errs.byPath.fact}>
          {(p) => <Textarea {...p} rows={3} value={form.fact} maxLength={600} onChange={(e) => set('fact', e.target.value)} />}
        </Field>
        {live && (
          <p role="alert" className="flex gap-2 text-xs text-warning bg-warning/10 border border-warning/25 rounded-lg p-2.5">
            <AlertTriangle size={14} className="shrink-0 mt-0.5" />
            <span>{live.message} <span className="font-mono">({live.tool})</span></span>
          </p>
        )}
        <div className="grid sm:grid-cols-2 gap-4">
          <Field label="Source" error={errs.byPath.source}>
            {(p) => (
              <Select {...p} value={form.source} onChange={(e) => set('source', e.target.value as KnowledgeInput['source'])}>
                {KNOWLEDGE_SOURCES.map((s) => <option key={s} value={s}>{s === 'pos' ? 'POS' : s === 'policy' ? 'Store policy' : 'Entered by hand'}</option>)}
              </Select>
            )}
          </Field>
          <Field label="Scope" hint="general, orders, account, catalog…" error={errs.byPath.scope}>
            {(p) => <Input {...p} value={form.scope} onChange={(e) => set('scope', e.target.value)} />}
          </Field>
        </div>
        <Field label="Intents it applies to" hint="Empty means any intent." error={errs.byPath.intents}>
          {(p) => <ChipInput {...p} value={form.intents} onChange={(v) => set('intents', v)} suggestions={names} placeholder="Type an intent and press Enter" />}
        </Field>
        <div className="grid sm:grid-cols-2 gap-4">
          <Field label="Valid from" error={errs.byPath.valid_from}>
            {(p) => <Input {...p} type="date" value={day(form.valid_from)} onChange={(e) => set('valid_from', toMs(e.target.value))} />}
          </Field>
          <Field label="Valid until" hint="Leave empty if it does not expire." error={errs.byPath.valid_until}>
            {(p) => <Input {...p} type="date" value={day(form.valid_until)} onChange={(e) => set('valid_until', toMs(e.target.value))} />}
          </Field>
        </div>
        <Field label="Verified by" hint="Who confirmed this is true." error={errs.byPath.verified_by}>
          {(p) => <Input {...p} value={form.verified_by ?? ''} onChange={(e) => set('verified_by', e.target.value || null)} />}
        </Field>
      </fieldset>
    </Sheet>
  );
}
