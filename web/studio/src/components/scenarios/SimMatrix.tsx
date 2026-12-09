'use client';
// A simulation run as a scenario × mode grid: did each mode reach the goal, in how many
// turns, with how many questions. A cell opens the path the agent took and links to the
// conversation in Reports.
import { useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, CircleAlert, Loader2, XCircle } from 'lucide-react';
import { AI_MODES, type AiMode } from '@/lib/api/turns';
import { describeGoal, type SimResult, type SimRun } from '@/lib/api/scenarios';
import { MODE_COLORS, STATUS } from '@/components/reports/charts';
import { duration } from '@/lib/format';
import { cn } from '@/lib/cn';

const CELL = {
  reached: { icon: CheckCircle2, color: STATUS.answered.color, label: 'Reached' },
  missed: { icon: XCircle, color: STATUS.fallback.color, label: 'Missed' },
  error: { icon: CircleAlert, color: STATUS.asked.color, label: 'Error' },
} as const;

export function SimMatrix({ run }: { run: SimRun }) {
  const modes = run.options.modes;
  const rows = run.options.scenarios;
  const results = run.results ?? [];
  const [open, setOpen] = useState<string | null>(null);
  const find = (i: number, mode: AiMode) => {
    const s = rows[i];
    return results.find((r) => (s.id ? r.scenario_id === s.id : r.title === s.title) && r.mode === mode) ?? null;
  };
  const opened = open ? results.find((r) => `${r.scenario_id ?? r.title}:${r.mode}` === open) ?? null : null;

  return (
    <div className="space-y-3">
      <div className="overflow-x-auto">
        <table className="w-full text-sm border-separate border-spacing-0">
          <caption className="sr-only">Goal reached per scenario and AI mode</caption>
          <thead>
            <tr>
              <th scope="col" className="text-left text-xs font-medium text-muted pb-2 pr-3">Scenario</th>
              {modes.map((m) => (
                <th key={m} scope="col" className="text-left text-xs font-medium text-muted pb-2 px-2 min-w-40">
                  <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm" style={{ background: MODE_COLORS[m] }} aria-hidden />{AI_MODES[m].label}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((s, i) => (
              <tr key={s.id ?? s.title}>
                <th scope="row" className="text-left font-normal align-top py-2 pr-3 border-t border-border">
                  <div className="font-medium">{s.title}</div>
                  {(() => { const any = results.find((r) => (s.id ? r.scenario_id === s.id : r.title === s.title)); return any ? <div className="text-[11px] text-muted-2">{describeGoal(any.goal)}{any.persona ? `, as ${any.persona}` : ''}</div> : null; })()}
                </th>
                {modes.map((m) => {
                  const r = find(i, m);
                  const key = `${s.id ?? s.title}:${m}`;
                  return (
                    <td key={m} className="align-top py-2 px-2 border-t border-border">
                      {r ? <Cell r={r} active={open === key} onClick={() => setOpen(open === key ? null : key)} />
                        : run.status === 'running' ? <span className="inline-flex items-center gap-1.5 text-xs text-muted"><Loader2 size={13} className="animate-spin" aria-hidden /> Waiting</span>
                          : <span className="text-xs text-muted-2">Not run</span>}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {opened && <Path r={opened} />}
    </div>
  );
}

function Cell({ r, active, onClick }: { r: SimResult; active: boolean; onClick: () => void }) {
  const c = CELL[r.status];
  const Icon = c.icon;
  return (
    <button type="button" onClick={onClick} aria-expanded={active}
      className={cn('w-full text-left rounded-lg border px-2.5 py-2 hover:bg-surface-2 transition-colors', active ? 'border-brand-400 bg-surface-2' : 'border-border')}>
      <span className="flex items-center gap-1.5 text-xs font-medium"><Icon size={14} style={{ color: c.color }} aria-hidden />{c.label}</span>
      <span className="mt-0.5 block text-[11px] text-muted tnum">
        {r.turns.length} turn{r.turns.length === 1 ? '' : 's'}, {r.clarifications} ask{r.clarifications === 1 ? '' : 's'}{r.fallbacks ? `, ${r.fallbacks} fallback` : ''} · {duration(r.ms)}
      </span>
    </button>
  );
}

function Path({ r }: { r: SimResult }) {
  return (
    <section aria-label={`${r.title} in ${AI_MODES[r.mode].label}`} className="rounded-lg border border-border bg-surface-2/50 p-3 space-y-2 text-xs animate-up-fast">
      <div className="flex flex-wrap items-center gap-2">
        <b className="text-sm">{r.title}</b>
        <span className="text-muted">{AI_MODES[r.mode].label}</span>
        {r.session_id && <Link className="ml-auto text-brand-300 hover:underline" href={`/reports?session=${encodeURIComponent(r.session_id)}`}>Open the conversation in Reports</Link>}
      </div>
      {r.reason && <p className="text-muted">{r.reason}</p>}
      {r.goal_check?.slots?.length ? (
        <ul className="flex flex-wrap gap-2">
          {r.goal_check.slots.map((s) => (
            <li key={s.slot} className="flex items-center gap-1">
              {s.ok ? <CheckCircle2 size={12} style={{ color: STATUS.answered.color }} aria-hidden /> : <XCircle size={12} style={{ color: STATUS.fallback.color }} aria-hidden />}
              {s.slot.replaceAll('_', ' ')}: want {String(s.want)}, got {s.got == null ? 'nothing' : String(s.got)}
            </li>
          ))}
        </ul>
      ) : null}
      <ol className="space-y-1.5">
        {r.turns.map((t) => (
          <li key={t.n} className="grid grid-cols-[1.5rem_1fr] gap-x-2">
            <span className="text-muted-2 tnum">{t.n}</span>
            <div className="min-w-0 space-y-0.5">
              <p><span className="text-muted">{t.by === 'persona' ? 'Persona' : 'Customer'}: </span><span className="whitespace-pre-wrap">{t.user}</span></p>
              <p><span className="text-muted">Agent: </span>{t.reply || <i className="text-muted-2">no reply</i>}</p>
              <p className="text-[11px] text-muted-2 font-mono">{t.intent ?? 'no intent'}{t.awaiting ? ` · waits for ${t.awaiting}` : ''}{t.tools.length ? ` · ${t.tools.map((x) => x.tool).join(', ')}` : ''} · {duration(t.ms)}</p>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
