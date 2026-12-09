'use client';
// The details the agent asked for, as a form built from the intent's slot_schema:
// labels, hints, examples, choices and number limits. It sends "slot: value" lines,
// the same text a customer could type.
import { useState } from 'react';
import { ClipboardList } from 'lucide-react';
import type { SlotDef } from '@/lib/api/turns';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { ChatCard, human } from './Card';

const BOOL = [{ v: 'oo', l: 'Yes' }, { v: 'hindi', l: 'No' }];

function choices(def?: SlotDef): string[] | null {
  const list = def?.values ?? def?.options;
  return Array.isArray(list) && list.length ? list.map(String) : null;
}

export function SlotCard({ slots, defs, busy, onSubmit }: {
  slots: string[]; defs: Map<string, SlotDef>; busy: boolean; onSubmit: (text: string) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const set = (name: string, v: string) => setValues((old) => ({ ...old, [name]: v }));

  return (
    <ChatCard icon={<ClipboardList size={15} />} title="Details the agent needs" label="Slot form">
      <form className="grid gap-2.5 sm:grid-cols-2" onSubmit={(e) => {
        e.preventDefault();
        if (busy) return;
        const filled = slots.map((s) => [s, (values[s] ?? '').trim()] as const).filter(([, v]) => v);
        if (!filled.length) return;
        onSubmit(filled.map(([s, v]) => `${s}: ${v}`).join('\n'));
        setValues({});
      }}>
        {slots.map((name) => {
          const def = defs.get(name);
          const type = String(def?.type ?? 'string').toLowerCase();
          const opts = choices(def);
          const id = `slot-${name}`;
          const label = def?.label || human(name);
          const required = def?.required !== false;
          return (
            <div key={name} className="flex flex-col gap-1 min-w-0">
              <label htmlFor={id} className="text-[11px] text-muted">
                {label}{required && <span className="text-muted-2"> (required)</span>}
              </label>
              {opts ? (
                <Select id={id} className="h-8 text-xs" required={required} disabled={busy} value={values[name] ?? ''} onChange={(e) => set(name, e.target.value)}>
                  <option value="">Choose…</option>
                  {opts.map((o) => <option key={o} value={o}>{human(o)}</option>)}
                </Select>
              ) : type === 'boolean' ? (
                <Select id={id} className="h-8 text-xs" required={required} disabled={busy} value={values[name] ?? ''} onChange={(e) => set(name, e.target.value)}>
                  <option value="">Choose…</option>
                  {BOOL.map((o) => <option key={o.v} value={o.v}>{o.l}</option>)}
                </Select>
              ) : (
                <Input id={id} className="h-8 text-xs" autoComplete="off" disabled={busy} required={required}
                  type={type === 'integer' || type === 'number' ? 'number' : 'text'}
                  step={type === 'integer' ? 1 : undefined}
                  min={def?.min} max={def?.max}
                  pattern={type === 'string' && def?.regex ? def.regex : undefined}
                  maxLength={250}
                  placeholder={def?.example ? `e.g. ${def.example}` : undefined}
                  value={values[name] ?? ''} onChange={(e) => set(name, e.target.value)} />
              )}
              {def?.prompt && <span className="text-[11px] text-muted-2">{def.prompt}</span>}
            </div>
          );
        })}
        <div className="sm:col-span-2 flex items-center gap-2">
          <Button type="submit" size="sm" disabled={busy}>Send details</Button>
          <span className="text-muted-2">Sent as a customer message, one line per detail.</span>
        </div>
      </form>
    </ChatCard>
  );
}
