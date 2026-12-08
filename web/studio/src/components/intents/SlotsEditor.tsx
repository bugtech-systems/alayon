'use client';
// Slots an intent collects before it can act: one card per slot with its type, the
// question the agent asks, an example answer and limits. Order matters: the agent
// asks for missing required slots in this order.
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { SLOT_TYPES, type SlotDef } from '@/lib/api/studio';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Badge } from '@/components/ui/Badge';

const blank = (): SlotDef => ({ name: '', type: 'string', label: '', prompt: '', example: '', required: true, description: '', min: null, max: null });

export function SlotsEditor({
  value, onChange, readOnly, mappedArgs = {},
}: {
  value: SlotDef[];
  onChange: (next: SlotDef[]) => void;
  readOnly?: boolean;
  /** slot name → tool arguments it feeds, shown on each card. */
  mappedArgs?: Record<string, string[]>;
}) {
  const set = (i: number, patch: Partial<SlotDef>) => onChange(value.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const move = (i: number, d: -1 | 1) => {
    const j = i + d;
    if (j < 0 || j >= value.length) return;
    const next = value.slice();
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next);
  };
  return (
    <div className="space-y-3">
      {value.length === 0 && <p className="text-xs text-muted">This intent collects no slots. Add one for each detail the agent must ask for (quantity, size, date…).</p>}
      {value.map((s, i) => {
        const numeric = s.type === 'integer' || s.type === 'number';
        return (
          <fieldset key={i} className="rounded-lg border border-border bg-surface-2/40 p-3 space-y-2.5" disabled={readOnly}>
            <legend className="sr-only">Slot {i + 1}</legend>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] text-muted-2 tnum w-5">{i + 1}.</span>
              <Input aria-label="Slot name" className="h-8 w-40 font-mono text-xs" placeholder="quantity" value={s.name}
                onChange={(e) => set(i, { name: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })} />
              <Select aria-label="Slot type" className="h-8 w-28 text-xs" value={s.type} onChange={(e) => set(i, { type: e.target.value as SlotDef['type'] })}>
                {SLOT_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
              </Select>
              <label className="flex items-center gap-1.5 text-xs">
                <input type="checkbox" checked={s.required} onChange={(e) => set(i, { required: e.target.checked })} /> required
              </label>
              {(mappedArgs[s.name] ?? []).map((a) => <Badge key={a} tone="blue" title="Tool argument filled from this slot">→ {a}</Badge>)}
              {!readOnly && (
                <div className="ml-auto flex items-center gap-1">
                  <Button type="button" size="icon" variant="ghost" className="h-7 w-7" aria-label="Move slot up" onClick={() => move(i, -1)} disabled={i === 0}><ArrowUp size={13} /></Button>
                  <Button type="button" size="icon" variant="ghost" className="h-7 w-7" aria-label="Move slot down" onClick={() => move(i, 1)} disabled={i === value.length - 1}><ArrowDown size={13} /></Button>
                  <Button type="button" size="icon" variant="ghost" className="h-7 w-7 text-danger" aria-label={`Remove slot ${s.name || i + 1}`} onClick={() => onChange(value.filter((_, j) => j !== i))}><Trash2 size={13} /></Button>
                </div>
              )}
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="text-[11px] text-muted space-y-1">Label
                <Input className="h-8 text-xs" placeholder="Quantity" value={s.label} onChange={(e) => set(i, { label: e.target.value })} />
              </label>
              <label className="text-[11px] text-muted space-y-1">Example answer
                <Input className="h-8 text-xs" placeholder="3" value={s.example} onChange={(e) => set(i, { example: e.target.value })} />
              </label>
              <label className="text-[11px] text-muted space-y-1 sm:col-span-2">Question the agent asks
                <Input className="h-8 text-xs" placeholder="Ilang galon po ang ipapa-refill?" value={s.prompt} onChange={(e) => set(i, { prompt: e.target.value })} />
              </label>
              <label className="text-[11px] text-muted space-y-1 sm:col-span-2">What it means (helps the model extract it)
                <Input className="h-8 text-xs" placeholder="Number of containers to refill." value={s.description} onChange={(e) => set(i, { description: e.target.value })} />
              </label>
              {numeric && (
                <>
                  <label className="text-[11px] text-muted space-y-1">Minimum
                    <Input className="h-8 text-xs" type="number" value={s.min ?? ''} onChange={(e) => set(i, { min: e.target.value === '' ? null : Number(e.target.value) })} />
                  </label>
                  <label className="text-[11px] text-muted space-y-1">Maximum
                    <Input className="h-8 text-xs" type="number" value={s.max ?? ''} onChange={(e) => set(i, { max: e.target.value === '' ? null : Number(e.target.value) })} />
                  </label>
                </>
              )}
            </div>
          </fieldset>
        );
      })}
      {!readOnly && (
        <Button type="button" size="sm" variant="secondary" onClick={() => onChange([...value, blank()])} disabled={value.length >= 12}>
          <Plus size={13} /> Add slot
        </Button>
      )}
    </div>
  );
}
