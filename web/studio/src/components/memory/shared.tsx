'use client';
// Pieces every Memory tab shares: intent lookups, field errors from the API,
// the filter toolbar, and bulk import / export.
import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Search, Upload } from 'lucide-react';
import { playground } from '@/lib/api/turns';
import { ApiError } from '@/lib/api/client';
import { memory, type MemoryIssue, type MemoryType, type MemoryUsage } from '@/lib/api/memory';
import { Button } from '@/components/ui/Button';
import { Input, Textarea } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Sheet } from '@/components/ui/Sheet';

/** Usage for the rows on screen, keyed by id. */
export function useMemoryUsage(ids: string[]) {
  const key = ids.slice().sort().join(',');
  const q = useQuery({
    queryKey: ['memory-usage', key],
    queryFn: () => memory.usage(ids),
    enabled: ids.length > 0,
    staleTime: 60_000,
  });
  return q.data?.usage ?? {};
}

/**
 * "Used 12× · 3 good · 1 bad · weight 1.04": how a record has done in real replies.
 * Ratings on replies that used an example move its retrieval weight (0.8 to 1.2).
 */
export function UsageLine({ usage, weighted = false, quiet = false }: { usage?: MemoryUsage; weighted?: boolean; quiet?: boolean }) {
  if (!usage || !usage.used) return quiet ? null : <span className="text-[11px] text-muted-2">Not used in a reply yet</span>;
  const w = usage.weight;
  return (
    <span className="text-[11px] text-muted-2 tnum" title="Replies in the last 90 days that used this, and how they were rated">
      Used {usage.used}×
      {usage.good > 0 && <span className="text-success"> · {usage.good} good</span>}
      {usage.bad > 0 && <span className="text-danger"> · {usage.bad} bad</span>}
      {weighted && w !== 1 && <span className={w > 1 ? 'text-success' : 'text-danger'}> · weight {w.toFixed(2)}</span>}
    </span>
  );
}

export function useIntentNames() {
  const q = useQuery({ queryKey: ['pg-intents'], queryFn: playground.intents, staleTime: 300_000 });
  return { names: (q.data?.intents ?? []).map((i) => i.name).sort(), intents: q.data?.intents ?? [], loading: q.isLoading };
}

/** API validation errors keyed by field path ("fact", "steps.1.tool"), plus a general message. */
export function fieldErrors(e: unknown): { byPath: Record<string, string>; message: string } {
  if (e instanceof ApiError) {
    const body = e.body as { issues?: MemoryIssue[] } | undefined;
    const byPath: Record<string, string> = {};
    for (const i of body?.issues ?? []) byPath[i.path || '_'] = i.tool ? `${i.message}` : i.message;
    return { byPath, message: body?.issues?.length ? 'Fix the highlighted fields.' : e.message };
  }
  return { byPath: {}, message: 'Could not save. Check that the AI API is running.' };
}

export function IntentSelect({ value, onChange, allowEmpty = false, emptyLabel = 'Any intent', ...aria }: {
  value: string; onChange: (v: string) => void; allowEmpty?: boolean; emptyLabel?: string;
  id?: string; 'aria-describedby'?: string; 'aria-invalid'?: boolean; 'aria-label'?: string;
}) {
  const { names } = useIntentNames();
  const options = value && !names.includes(value) ? [value, ...names] : names;
  return (
    <Select value={value} onChange={(e) => onChange(e.target.value)} {...aria}>
      {allowEmpty && <option value="">{emptyLabel}</option>}
      {!allowEmpty && !value && <option value="" disabled>Choose an intent</option>}
      {options.map((n) => <option key={n} value={n}>{n}</option>)}
    </Select>
  );
}

export function Toolbar({
  type, intent, onIntent, q, onQ, extra, onAdd, canEdit, addLabel,
}: {
  type: MemoryType;
  intent: string; onIntent: (v: string) => void;
  q?: string; onQ?: (v: string) => void;
  extra?: React.ReactNode;
  onAdd?: () => void;
  canEdit: boolean;
  addLabel: string;
}) {
  const [bulk, setBulk] = useState(false);
  return (
    <div className="flex flex-wrap items-end gap-2 p-3 border-b border-border">
      <div className="w-full sm:w-56">
        <IntentSelect value={intent} onChange={onIntent} allowEmpty aria-label="Filter by intent" />
      </div>
      {onQ && (
        <div className="relative w-full sm:w-64">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-2" aria-hidden />
          <Input className="pl-8" value={q ?? ''} onChange={(e) => onQ(e.target.value)} placeholder="Search text" aria-label="Search text" />
        </div>
      )}
      {extra}
      <div className="flex gap-2 ml-auto">
        <Button size="sm" variant="secondary" onClick={() => setBulk(true)}><Upload size={14} /> Import / export</Button>
        {canEdit && onAdd && <Button size="sm" onClick={onAdd}>{addLabel}</Button>}
      </div>
      <BulkSheet type={type} open={bulk} onClose={() => setBulk(false)} canEdit={canEdit} />
    </div>
  );
}

const LABEL: Record<MemoryType, string> = { procedures: 'procedures', knowledge: 'facts', examples: 'examples', phrasings: 'phrasings' };

/** Export every record of a type as JSON; import a JSON array (all or nothing, or keep the valid ones). */
export function BulkSheet({ type, open, onClose, canEdit }: { type: MemoryType; open: boolean; onClose: () => void; canEdit: boolean }) {
  const qc = useQueryClient();
  const [text, setText] = useState('');
  const [partial, setPartial] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string; invalid?: Array<{ index: number; issues: MemoryIssue[] }> } | null>(null);
  const file = useRef<HTMLInputElement>(null);

  async function download() {
    setBusy(true);
    try {
      const r = await memory.exportAll(type);
      const blob = new Blob([JSON.stringify(r.records, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `alayon-${type}-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      setResult({ ok: true, message: `Exported ${r.records.length} ${LABEL[type]}.` });
    } catch (e) {
      setResult({ ok: false, message: e instanceof ApiError ? e.message : 'Export failed' });
    } finally { setBusy(false); }
  }

  async function upload() {
    let records: unknown;
    try { records = JSON.parse(text); } catch { setResult({ ok: false, message: 'That is not valid JSON.' }); return; }
    const list = Array.isArray(records) ? records : (records as { records?: unknown[] })?.records;
    if (!Array.isArray(list)) { setResult({ ok: false, message: 'Paste a JSON array of records (or { "records": [...] }).' }); return; }
    setBusy(true);
    try {
      const r = await memory.importAll(type, list, partial);
      setResult({ ok: true, message: `Imported ${r.created} of ${list.length} ${LABEL[type]}.`, invalid: r.invalid });
      await qc.invalidateQueries({ queryKey: ['memory'] });
    } catch (e) {
      const body = (e as ApiError).body as { invalid?: Array<{ index: number; issues: MemoryIssue[] }> } | undefined;
      setResult({ ok: false, message: body?.invalid?.length ? `Nothing imported: ${body.invalid.length} record(s) are invalid.` : (e as Error).message, invalid: body?.invalid });
    } finally { setBusy(false); }
  }

  return (
    <Sheet open={open} onClose={onClose} title={`Import or export ${LABEL[type]}`}
      description="Export downloads every record as JSON. Import checks every record first, the same way the editor does.">
      <div className="space-y-4">
        <Button variant="secondary" onClick={download} disabled={busy}><Download size={14} /> Download JSON</Button>
        {canEdit ? (
          <div className="space-y-2">
            <label htmlFor={`bulk-${type}`} className="block text-xs font-medium text-muted">Records to import (JSON array)</label>
            <Textarea id={`bulk-${type}`} rows={10} className="font-mono text-xs" value={text} onChange={(e) => setText(e.target.value)}
              placeholder='[{ "subject": "Delivery days", "fact": "We deliver Monday to Saturday." }]' />
            <div className="flex flex-wrap items-center gap-3">
              <input ref={file} type="file" accept="application/json,.json" className="sr-only" aria-label="Choose a JSON file"
                onChange={async (e) => { const f = e.target.files?.[0]; if (f) setText(await f.text()); }} />
              <Button size="sm" variant="ghost" onClick={() => file.current?.click()}>Load a file</Button>
              <label className="inline-flex items-center gap-2 text-xs text-muted">
                <input type="checkbox" checked={partial} onChange={(e) => setPartial(e.target.checked)} />
                Import the valid records even if some are invalid
              </label>
              <Button size="sm" onClick={upload} disabled={busy || !text.trim()} className="ml-auto">Import</Button>
            </div>
          </div>
        ) : (
          <p className="text-xs text-muted">Your role can export but not import.</p>
        )}
        {result && (
          <div role="status" className={result.ok ? 'text-xs text-success' : 'text-xs text-danger'}>
            <p>{result.message}</p>
            {result.invalid?.slice(0, 20).map((r) => (
              <p key={r.index} className="text-muted mt-1">Record {r.index + 1}: {r.issues.map((i) => `${i.path || 'record'}: ${i.message}`).join('; ')}</p>
            ))}
          </div>
        )}
      </div>
    </Sheet>
  );
}
