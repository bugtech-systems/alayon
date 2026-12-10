'use client';
// Logs tab: the raw records of the selected turn, for debugging and sharing.
import { useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import type { PlaygroundTurn } from '@/lib/api/turns';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';

type Entry = { key: string; label: string; data: unknown };

function entries(turn: PlaygroundTurn): Entry[] {
  const stages = (turn.trace?.stages || {}) as Record<string, unknown>;
  const list: Entry[] = [
    { key: 'loop', label: 'Loop record (meta.loop)', data: turn.outbound?.meta?.loop ?? null },
    { key: 'timings', label: 'Timings', data: turn.timings ?? null },
    { key: 'tools', label: 'Tool runs', data: turn.tool_runs ?? [] },
    { key: 'session', label: 'Session after the turn', data: turn.session ?? null },
    { key: 'analysis', label: 'Analysis', data: turn.analysis ?? null },
  ];
  for (const [name, data] of Object.entries(stages)) list.push({ key: `stage.${name}`, label: `Trace stage: ${name}`, data });
  return list.filter((e) => e.data != null && !(Array.isArray(e.data) && e.data.length === 0));
}

export function LogsPanel({ turn }: { turn: PlaygroundTurn }) {
  const [filter, setFilter] = useState('');
  const [copied, setCopied] = useState<string | null>(null);
  const all = entries(turn);
  const shown = filter ? all.filter((e) => (e.label + JSON.stringify(e.data)).toLowerCase().includes(filter.toLowerCase())) : all;

  async function copy(key: string, data: unknown) {
    try {
      await navigator.clipboard.writeText(JSON.stringify(data, null, 2));
      setCopied(key);
      setTimeout(() => setCopied(null), 1500);
    } catch { /* clipboard blocked */ }
  }

  function download() {
    const blob = new Blob([JSON.stringify(turn, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `turn-${turn.outbound?.id ?? turn.trace_id ?? 'unknown'}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  return (
    <div className="p-4 space-y-3">
      <div className="flex gap-2">
        <label htmlFor="log-filter" className="sr-only">Filter logs</label>
        <Input id="log-filter" className="h-8 text-xs" placeholder="Filter, for example grounding or order_create" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <Button size="sm" variant="secondary" onClick={download}><Download size={13} /> JSON</Button>
      </div>
      {turn.trace_id && <p className="text-[11px] text-muted-2 font-mono">trace {turn.trace_id}</p>}
      {shown.length === 0 && <p className="text-xs text-muted">No log entries{filter ? ' match' : ' for this turn'}.</p>}
      {shown.map((e) => (
        <details key={e.key} className="rounded-lg border border-border bg-surface-2/50 group" open={e.key === 'loop'}>
          <summary className="cursor-pointer select-none px-3 py-2 text-xs font-medium flex items-center gap-2">
            {e.label}
            <button type="button" className="ml-auto text-muted hover:text-foreground" aria-label={`Copy ${e.label}`}
              onClick={(ev) => { ev.preventDefault(); void copy(e.key, e.data); }}>
              {copied === e.key ? <Check size={13} /> : <Copy size={13} />}
            </button>
          </summary>
          <pre className="px-3 pb-3 text-[11px] leading-relaxed font-mono whitespace-pre-wrap break-all max-h-96 overflow-auto">{JSON.stringify(e.data, null, 2)}</pre>
        </details>
      ))}
    </div>
  );
}
