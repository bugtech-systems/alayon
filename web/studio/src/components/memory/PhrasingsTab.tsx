'use client';
// Phrasings: the ways customers say an intent. The classifier compares each message
// with them, so a few real phrasings per intent fix most mis-routed turns.
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Quote } from 'lucide-react';
import { memory, LANGUAGES, type Phrasing, type PhrasingInput } from '@/lib/api/memory';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Empty } from '@/components/ui/Empty';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { fieldErrors, IntentSelect, Toolbar, UsageLine, useMemoryUsage } from './shared';
import { RowActions } from './RowActions';
import { Loading, LoadError } from '@/components/ui/State';

export function PhrasingsTab({ canEdit }: { canEdit: boolean }) {
  const [intent, setIntent] = useState('');
  const [q, setQ] = useState('');
  const list = useQuery({
    queryKey: ['memory', 'phrasings', intent, q],
    queryFn: () => memory.phrasings({ intent: intent || undefined, q: q || undefined }),
  });
  const groups = useMemo(() => {
    const m = new Map<string, Phrasing[]>();
    for (const p of list.data?.rows ?? []) {
      const k = p.intent ?? '(no intent)';
      m.set(k, [...(m.get(k) ?? []), p]);
    }
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [list.data]);
  const usage = useMemoryUsage((list.data?.rows ?? []).map((p) => p.id));

  return (
    <div>
      <Toolbar type="phrasings" intent={intent} onIntent={setIntent} q={q} onQ={setQ} canEdit={canEdit} addLabel="" />
      {canEdit && <QuickAdd defaultIntent={intent} />}
      {list.isLoading ? <Loading className="p-4" />
        : list.isError ? <LoadError what={"phrasings"} error={list.error} onRetry={() => list.refetch()} />
        : groups.length === 0 ? (
          <Empty icon={<Quote size={18} />} title="No phrasings yet" description="Add how customers actually word each request, in Taglish, Tagalog or English." />
        ) : (
          <div className="divide-y divide-border">
            {groups.map(([name, rows]) => (
              <section key={name} className="px-4 py-3" aria-label={`Phrasings for ${name}`}>
                <h3 className="text-xs font-mono text-brand-200 mb-2">{name} <span className="text-muted-2">· {rows.length}</span></h3>
                <ul className="space-y-1">
                  {rows.map((p) => (
                    <li key={p.id} className="flex items-center gap-2 text-sm">
                      <span className="flex-1 min-w-0 break-words">“{p.text}”</span>
                      <UsageLine usage={usage[p.id]} quiet />
                      {p.prev_intent && <Badge className="font-mono" title="Only after this intent">after {p.prev_intent}</Badge>}
                      {p.language && <Badge tone="blue">{p.language}</Badge>}
                      {p.is_active === false && <Badge tone="red">off</Badge>}
                      <RowActions type="phrasings" id={p.id} active={p.is_active !== false} canEdit={canEdit} />
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
    </div>
  );
}

function QuickAdd({ defaultIntent }: { defaultIntent: string }) {
  const qc = useQueryClient();
  const [form, setForm] = useState<PhrasingInput>({ intent: defaultIntent, text: '', language: 'taglish', prev_intent: null });
  const intent = form.intent || defaultIntent;
  const save = useMutation({
    mutationFn: () => memory.savePhrasing({ ...form, intent }),
    onSuccess: async () => { setForm((f) => ({ ...f, text: '' })); await qc.invalidateQueries({ queryKey: ['memory'] }); },
  });
  const err = save.isError ? fieldErrors(save.error) : null;
  return (
    <form className="flex flex-wrap items-end gap-2 p-3 border-b border-border bg-surface-2/40"
      onSubmit={(e) => { e.preventDefault(); if (intent && form.text.trim()) save.mutate(); }}>
      <div className="w-full sm:w-52"><IntentSelect value={intent} onChange={(v) => setForm((f) => ({ ...f, intent: v }))} aria-label="Intent for the new phrasing" /></div>
      <Input className="flex-1 min-w-48" value={form.text} onChange={(e) => setForm((f) => ({ ...f, text: e.target.value }))}
        placeholder="How a customer says it, e.g. magkano po isang galon" aria-label="New phrasing" maxLength={400} />
      <Select className="w-32" value={form.language} onChange={(e) => setForm((f) => ({ ...f, language: e.target.value as PhrasingInput['language'] }))} aria-label="Language">
        {LANGUAGES.map((l) => <option key={l} value={l}>{l}</option>)}
      </Select>
      <Button size="md" type="submit" disabled={!intent || !form.text.trim() || save.isPending}>Add phrasing</Button>
      {err && <p role="alert" className="w-full text-xs text-danger">{Object.values(err.byPath)[0] ?? err.message}</p>}
    </form>
  );
}
