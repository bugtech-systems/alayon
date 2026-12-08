'use client';
// Conversation river: one lane per session, one block per turn in order. Each block
// names the intent and is marked by outcome (icon + colour + label), so intent
// sequences and where conversations stall can be read at a glance.
import { MODE_COLORS, STATUS, type Status } from './charts';
import { cn } from '@/lib/cn';

export type LaneTurn = {
  id: string;
  session_id: string;
  intent: string | null;
  stage: string | null;
  created_at: number;
  user_text: string | null;
  loop: { mode?: string | null; outcome?: { awaiting?: string | null } | null; route?: { confidence?: number | null } | null } | null;
};

export function statusOf(t: LaneTurn): Status {
  if (/fallback/.test(t.intent ?? '') || /fallback|fatal|handoff/.test(t.stage ?? '')) return 'fallback';
  if (t.loop?.outcome?.awaiting) return 'asked';
  return 'answered';
}

const MODE_LABEL: Record<string, string> = { strict: 'Strict', open: 'Open', training: 'Training', guided: 'Guided SMS' };

export function IntentLanes({ turns, selected, onSelect, onSession, maxLanes = 12 }: {
  turns: LaneTurn[];
  selected: string;
  onSelect: (id: string) => void;
  onSession: (sessionId: string) => void;
  maxLanes?: number;
}) {
  const bySession = new Map<string, LaneTurn[]>();
  for (const t of turns) bySession.set(t.session_id, [...(bySession.get(t.session_id) ?? []), t]);
  const lanes = [...bySession.entries()]
    .map(([sid, ts]) => ({ sid, turns: ts.slice().sort((a, b) => a.created_at - b.created_at) }))
    .sort((a, b) => b.turns.at(-1)!.created_at - a.turns.at(-1)!.created_at)
    .slice(0, maxLanes);
  if (!lanes.length) return <p className="text-sm text-muted">No conversations in this range. Chat in the Playground to see them here.</p>;
  const when = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  return (
    <div className="space-y-3">
      <ul className="flex flex-wrap gap-4 text-xs text-muted" aria-label="Legend">
        {(Object.keys(STATUS) as Status[]).map((k) => (
          <li key={k} className="flex items-center gap-1.5">
            <span className="grid h-4 w-4 place-items-center rounded-sm text-[10px] font-bold text-[#06121b]" style={{ background: STATUS[k].color }} aria-hidden="true">{STATUS[k].icon}</span>
            {STATUS[k].label}
          </li>
        ))}
      </ul>
      <ol className="space-y-2" aria-label="Conversations, newest first">
        {lanes.map(({ sid, turns: ts }) => {
          const mode = ts.find((t) => t.loop?.mode)?.loop?.mode ?? null;
          return (
            <li key={sid} className="grid gap-2 sm:grid-cols-[148px_1fr] sm:items-center">
              <button type="button" onClick={() => onSession(sid)} className="flex items-center gap-2 text-left text-xs text-muted hover:text-foreground" title="Show only this session">
                {mode && mode in MODE_COLORS && <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: MODE_COLORS[mode as keyof typeof MODE_COLORS] }} aria-hidden="true" />}
                <span>
                  <span className="block text-foreground">{when.format(ts[0].created_at)}</span>
                  {ts.length} turn{ts.length === 1 ? '' : 's'}{mode ? `, ${MODE_LABEL[mode] ?? mode}` : ''}
                </span>
              </button>
              <ol className="flex items-center gap-0 overflow-x-auto pb-1" aria-label={`Session started ${when.format(ts[0].created_at)}`}>
                {ts.map((t, i) => {
                  const s = statusOf(t);
                  const conf = t.loop?.route?.confidence;
                  return (
                    <li key={t.id} className="flex shrink-0 items-center">
                      {i > 0 && <span aria-hidden="true" className="h-px w-3 bg-border-2" />}
                      <button type="button" onClick={() => onSelect(t.id)} aria-pressed={selected === t.id}
                        title={`“${t.user_text ?? ''}”\n${t.intent ?? 'no intent'}${conf != null ? `, confidence ${Number(conf).toFixed(2)}` : ''}\n${STATUS[s].label}`}
                        className={cn(
                          'flex h-8 max-w-56 items-center gap-1.5 rounded-md border border-border bg-surface-2 pl-1 pr-2.5 text-xs transition-colors hover:border-border-2',
                          selected === t.id && 'border-brand-400 ring-2 ring-brand-500/30',
                        )}>
                        <span className="grid h-5 w-5 shrink-0 place-items-center rounded-[4px] text-[11px] font-bold text-[#06121b]" style={{ background: STATUS[s].color }}>
                          <span aria-hidden="true">{STATUS[s].icon}</span><span className="sr-only">{STATUS[s].label}:</span>
                        </span>
                        <span className="truncate">{(t.intent ?? 'no intent').replaceAll('_', ' ')}</span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
