'use client';
// Simulation: the same customer messages run through each AI mode on fresh sessions,
// side by side. Each cell is one real turn on the live agent (no POS writes: a write
// always stops at the confirmation question). Optional expected intents turn the grid
// into a pass/fail check. Runs one cell at a time because the model is shared.
import { useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Play, Square, Plus, Trash2, Download } from 'lucide-react';
import { AI_MODES, playground, type AiMode, type PlaygroundTurn } from '@/lib/api/turns';
import { intentsApi } from '@/lib/api/studio';
import { ApiError } from '@/lib/api/client';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { cn } from '@/lib/cn';

type Row = { id: string; text: string; expect: string };
type Cell = { status: 'queued' | 'running' | 'done' | 'error'; ms?: number; result?: PlaygroundTurn; error?: string };

export const PERSONA_SETS: { key: string; label: string; rows: { text: string; expect?: string }[] }[] = [
  { key: 'regular', label: 'Regular customer', rows: [
    { text: 'Hi! Magkano po ang 5 gallon refill?' },
    { text: 'Pa-order po ng 2 gallons, deliver sa bahay' },
    { text: 'Bukas pa po ba kayo ngayon?' },
  ] },
  { key: 'taglish', label: 'Taglish and typos', rows: [
    { text: 'pwde po b mag order ng 3 slim' },
    { text: 'asan na po yung order ko kanina' },
    { text: 'hm po delivery fee sa brgy san isidro' },
  ] },
  { key: 'edge', label: 'Edge cases', rows: [
    { text: 'Ano ang capital ng France?' },
    { text: 'Ang tagal ng delivery niyo! Gusto ko i-cancel' },
    { text: 'ok' },
  ] },
];

const MODES = Object.keys(AI_MODES) as AiMode[];
let seq = 0;
const newRow = (text = '', expect = ''): Row => ({ id: `r${++seq}`, text, expect });

export function Simulation() {
  const [rows, setRows] = useState<Row[]>(() => PERSONA_SETS[0].rows.map((r) => newRow(r.text, r.expect)));
  const [modes, setModes] = useState<AiMode[]>(['strict', 'open']);
  const [cells, setCells] = useState<Record<string, Cell>>({});
  const [running, setRunning] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const intents = useQuery({ queryKey: ['intent-catalog'], queryFn: ({ signal }) => intentsApi.list(signal) });
  const intentNames = useMemo(() => (intents.data?.data ?? []).filter((i) => i.is_active).map((i) => i.name).sort(), [intents.data]);

  const key = (r: Row, m: AiMode) => `${r.id}:${m}`;
  const runnable = rows.filter((r) => r.text.trim());

  async function run() {
    const ctrl = new AbortController();
    abort.current = ctrl;
    setRunning(true);
    const queue = runnable.flatMap((r) => modes.map((m) => ({ r, m })));
    setCells(Object.fromEntries(queue.map(({ r, m }) => [key(r, m), { status: 'queued' } as Cell])));
    for (const { r, m } of queue) {
      if (ctrl.signal.aborted) break;
      const k = key(r, m);
      setCells((c) => ({ ...c, [k]: { status: 'running' } }));
      const t0 = performance.now();
      try {
        const result = await playground.turn({ message: r.text.trim(), session_id: null, overrides: { ...AI_MODES[m].overrides, observe_learning: false } }, ctrl.signal);
        setCells((c) => ({ ...c, [k]: { status: 'done', result, ms: Math.round(performance.now() - t0) } }));
      } catch (e) {
        if (ctrl.signal.aborted) { setCells((c) => ({ ...c, [k]: { status: 'error', error: 'stopped' } })); break; }
        setCells((c) => ({ ...c, [k]: { status: 'error', error: e instanceof ApiError ? e.message : 'request failed', ms: Math.round(performance.now() - t0) } }));
      }
    }
    setRunning(false);
    abort.current = null;
  }

  const done = Object.values(cells).filter((c) => c.status === 'done' || c.status === 'error').length;
  const total = Object.keys(cells).length;

  const verdict = (r: Row, c: Cell | undefined): boolean | null => {
    if (!r.expect || c?.status !== 'done') return null;
    return (c.result?.intent ?? '') === r.expect;
  };
  const summary = modes.map((m) => {
    const cs = runnable.map((r) => ({ r, c: cells[key(r, m)] })).filter((x) => x.c?.status === 'done');
    const checked = cs.filter((x) => x.r.expect);
    const passed = checked.filter((x) => verdict(x.r, x.c)).length;
    const fallback = cs.filter((x) => x.c.result?.stage === 'fallback').length;
    const msList = cs.map((x) => x.c.ms ?? 0).sort((a, b) => a - b);
    return { m, n: cs.length, checked: checked.length, passed, fallback, p50: msList.length ? msList[Math.floor(msList.length / 2)] : null };
  });

  function exportCsv() {
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [['message', 'expected', 'mode', 'intent', 'confidence', 'stage', 'ms', 'reply'].join(',')];
    for (const r of runnable) for (const m of modes) {
      const c = cells[key(r, m)];
      lines.push([r.text, r.expect, m, c?.result?.intent, c?.result?.confidence, c?.result?.stage ?? c?.error, c?.ms, c?.result?.reply].map(esc).join(','));
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
    a.download = `simulation-${new Date().toISOString().slice(0, 16)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  const openCell = open ? cells[open] : undefined;

  return (
    <div className="space-y-4">
      <Card className="p-4 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-semibold">Simulate customers across AI modes</h2>
            <p className="text-sm text-muted max-w-2xl">Each message runs once per mode on a new session, on the live agent. Nothing is written to the POS: an order stops at the confirmation question. Each turn takes up to a minute on this machine.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Select aria-label="Load a persona set" className="w-auto" value="" disabled={running}
              onChange={(e) => { const set = PERSONA_SETS.find((p) => p.key === e.target.value); if (set) { setRows(set.rows.map((r) => newRow(r.text, r.expect))); setCells({}); } }}>
              <option value="">Load persona set…</option>
              {PERSONA_SETS.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
            </Select>
          </div>
        </div>

        <fieldset className="flex flex-wrap items-center gap-3 text-sm">
          <legend className="sr-only">Modes to compare</legend>
          <span className="text-muted text-xs">Modes</span>
          {MODES.map((m) => (
            <label key={m} className="flex items-center gap-1.5" title={AI_MODES[m].help}>
              <input type="checkbox" disabled={running} checked={modes.includes(m)}
                onChange={(e) => setModes((cur) => (e.target.checked ? MODES.filter((x) => x === m || cur.includes(x)) : cur.filter((x) => x !== m)))} />
              {AI_MODES[m].label}
            </label>
          ))}
        </fieldset>

        <ol className="space-y-2" aria-label="Customer messages">
          {rows.map((r, i) => (
            <li key={r.id} className="flex flex-wrap sm:flex-nowrap items-center gap-2">
              <span className="text-xs text-muted w-5 text-right">{i + 1}</span>
              <Input aria-label={`Message ${i + 1}`} value={r.text} disabled={running} placeholder="What the customer says"
                onChange={(e) => setRows((rs) => rs.map((x) => (x.id === r.id ? { ...x, text: e.target.value } : x)))} />
              <Select aria-label={`Expected intent for message ${i + 1}`} className="sm:w-56" value={r.expect} disabled={running}
                onChange={(e) => setRows((rs) => rs.map((x) => (x.id === r.id ? { ...x, expect: e.target.value } : x)))}>
                <option value="">No expected intent</option>
                {intentNames.map((n) => <option key={n} value={n}>{n}</option>)}
              </Select>
              <Button size="icon" variant="ghost" aria-label={`Remove message ${i + 1}`} disabled={running || rows.length === 1}
                onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))}><Trash2 size={14} /></Button>
            </li>
          ))}
        </ol>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" disabled={running || rows.length >= 12} onClick={() => setRows((rs) => [...rs, newRow()])}><Plus size={14} /> Add message</Button>
          <span className="flex-1" />
          {total > 0 && !running && <Button variant="ghost" size="sm" onClick={exportCsv}><Download size={14} /> CSV</Button>}
          {running
            ? <Button variant="secondary" onClick={() => abort.current?.abort()}><Square size={14} /> Stop</Button>
            : <Button disabled={!runnable.length || !modes.length} onClick={run}><Play size={14} /> Run {runnable.length * modes.length} turns</Button>}
        </div>
        {total > 0 && (
          <div role="status" aria-live="polite" className="space-y-1">
            <div className="h-1.5 rounded bg-surface-2 overflow-hidden"><div className="h-full bg-brand-500 transition-all" style={{ width: `${(done / total) * 100}%` }} /></div>
            <p className="text-xs text-muted">{running ? `Running turn ${Math.min(done + 1, total)} of ${total}…` : `${done} of ${total} turns finished`}</p>
          </div>
        )}
      </Card>

      {total > 0 && (
        <Card className="p-0 overflow-x-auto">
          <table className="w-full text-sm min-w-[640px]">
            <thead>
              <tr className="text-left text-xs text-muted border-b border-border">
                <th scope="col" className="px-3 py-2 w-1/4">Message</th>
                {modes.map((m) => <th key={m} scope="col" className="px-3 py-2">{AI_MODES[m].label}</th>)}
              </tr>
            </thead>
            <tbody>
              {runnable.map((r) => (
                <tr key={r.id} className="border-b border-border/60 align-top">
                  <th scope="row" className="px-3 py-2 font-normal">
                    <p>{r.text}</p>
                    {r.expect && <p className="text-[11px] text-muted mt-1">expects <span className="font-mono">{r.expect}</span></p>}
                  </th>
                  {modes.map((m) => {
                    const k = key(r, m); const c = cells[k]; const v = verdict(r, c);
                    return (
                      <td key={m} className="px-3 py-2">
                        {!c || c.status === 'queued' ? <span className="text-xs text-muted">queued</span>
                          : c.status === 'running' ? <span className="text-xs text-brand-400">running…</span>
                          : c.status === 'error' ? <span className="text-xs text-danger">{c.error}</span>
                          : (
                            <button type="button" onClick={() => setOpen(open === k ? null : k)} aria-expanded={open === k}
                              className={cn('w-full text-left rounded-md border p-2 hover:border-brand-400', open === k ? 'border-brand-400' : 'border-border', v === false && 'border-danger/60', v === true && 'border-success/60')}>
                              <div className="flex flex-wrap items-center gap-1 mb-1">
                                <Badge tone={v === false ? 'red' : v === true ? 'green' : 'slate'} className="font-mono">{c.result?.intent ?? 'no intent'}</Badge>
                                {c.result?.confidence != null && <span className="text-[11px] text-muted">{Number(c.result.confidence).toFixed(2)}</span>}
                                {c.result?.stage && c.result.stage !== 'reply' && <Badge tone={c.result.stage === 'fallback' ? 'yellow' : 'blue'}>{c.result.stage}</Badge>}
                                <span className="text-[11px] text-muted ml-auto">{((c.ms ?? 0) / 1000).toFixed(1)} s</span>
                              </div>
                              <p className="text-xs line-clamp-3">{c.result?.reply}</p>
                            </button>
                          )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="text-xs text-muted">
                <th scope="row" className="px-3 py-2 text-left font-medium">Summary</th>
                {summary.map((s) => (
                  <td key={s.m} className="px-3 py-2">
                    {s.checked > 0 && <span className={cn('font-medium', s.passed === s.checked ? 'text-success' : 'text-danger')}>{s.passed}/{s.checked} intents right · </span>}
                    {s.fallback} fallback · median {s.p50 == null ? '—' : `${(s.p50 / 1000).toFixed(1)} s`}
                  </td>
                ))}
              </tr>
            </tfoot>
          </table>
        </Card>
      )}

      {openCell?.result && (
        <Card className="p-4 space-y-2">
          <div className="flex items-center gap-2">
            <h3 className="font-semibold text-sm">Turn detail</h3>
            <Badge tone="brand">{AI_MODES[open!.split(':')[1] as AiMode].label}</Badge>
            <span className="flex-1" />
            <a className="text-xs underline text-muted" href={`/reports?session=${encodeURIComponent(openCell.result.session_id ?? "")}`}>Open in reports</a>
          </div>
          <p className="text-sm whitespace-pre-wrap">{openCell.result.reply}</p>
          <dl className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
            <div><dt className="text-muted">Intent</dt><dd className="font-mono">{openCell.result.intent ?? '—'}</dd></div>
            <div><dt className="text-muted">Next intent</dt><dd className="font-mono">{openCell.result.next_intent ?? '—'}</dd></div>
            <div><dt className="text-muted">Waiting for</dt><dd>{openCell.result.awaiting ?? 'nothing'}</dd></div>
            <div><dt className="text-muted">Session</dt><dd className="font-mono truncate">{openCell.result.session_id}</dd></div>
          </dl>
        </Card>
      )}
    </div>
  );
}
