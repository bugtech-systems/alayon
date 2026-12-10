'use client';
// Context tab: the session context every stage of a turn reads (Studio v2 §4) — slot
// values with where each came from, the current intent's required and missing slots,
// the last intents and what each extracted, and earlier tool results with freshness.
// "Now" is what the next turn starts from; "This turn" is what the selected turn saw.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { playground, type ContextSource, type SlotSource, type TurnContext } from '@/lib/api/turns';
import { dateTime } from '@/lib/format';
import { cn } from '@/lib/cn';
import { Badge, type BadgeTone } from '@/components/ui/Badge';
import { Empty } from '@/components/ui/Empty';
import { Loading, LoadError } from '@/components/ui/State';
import { Section } from './PipelinePanel';

const SOURCE_TONE: Record<SlotSource, BadgeTone> = { customer: 'brand', system: 'slate', agent: 'purple', unknown: 'slate' };
const SOURCE_LABEL: Record<SlotSource, string> = { customer: 'customer said', system: 'from contact', agent: 'agent set', unknown: 'earlier' };
const STORE_LABEL: Record<ContextSource, string> = { redis: 'Redis', memory: 'API memory', postgres: 'Postgres copy', empty: 'new session' };

const show = (v: unknown) => (v == null ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v));

type View = 'now' | 'turn';

export function ContextPanel({ sessionId, version, turnContext }: {
  sessionId: string | null;
  version: number;
  /** trace.context.input of the selected turn, when it has one. */
  turnContext: TurnContext | null;
}) {
  const [view, setView] = useState<View>('now');
  const now = useQuery({
    queryKey: ['pg-turn-context', sessionId, version],
    queryFn: () => playground.sessionContext(sessionId!),
    enabled: Boolean(sessionId),
  });

  if (!sessionId) return <Empty title="No session yet" description="Send a message to start one." />;
  const active = view === 'turn' && turnContext ? turnContext : now.data?.context ?? null;

  return (
    <div className="p-4 space-y-5 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <div role="radiogroup" aria-label="Which context" className="inline-flex rounded-lg border border-border p-0.5 text-xs">
          {([['now', 'Next turn starts from'], ['turn', 'Selected turn saw']] as const).map(([k, label]) => (
            <button key={k} type="button" role="radio" aria-checked={view === k} disabled={k === 'turn' && !turnContext}
              onClick={() => setView(k)}
              className={cn('px-2.5 py-1 rounded-md disabled:opacity-40', view === k ? 'bg-surface-3 text-foreground' : 'text-muted hover:text-foreground')}>
              {label}
            </button>
          ))}
        </div>
        {view === 'now' && now.data && <span className="text-[11px] text-muted">read from {STORE_LABEL[now.data.source]}</span>}
      </div>

      {view === 'now' && now.isLoading ? <Loading rows={4} />
        : view === 'now' && (now.isError || !now.data) ? <LoadError what="the context" error={now.error} onRetry={() => now.refetch()} />
        : active ? <ContextView ctx={active} /> : null}
    </div>
  );
}

function ContextView({ ctx }: { ctx: TurnContext }) {
  const cur = ctx.intents.current;
  return (
    <>
      <p className="text-xs text-muted">Turn {ctx.session.turn}{ctx.awaiting ? <> · waiting for <b className="text-foreground">{ctx.awaiting.kind}</b></> : null}</p>

      <Section title="Current intent">
        {cur ? (
          <div className="space-y-2">
            <p className="font-mono text-xs">{cur.name}</p>
            {cur.required.length ? (
              <ul className="flex flex-wrap gap-1.5" aria-label="Slots this intent needs">
                {cur.required.map((s) => {
                  const filled = cur.filled.includes(s.name);
                  const missing = cur.missing.includes(s.name);
                  return (
                    <li key={s.name}>
                      <Badge tone={filled ? 'green' : missing ? 'yellow' : 'slate'} className="font-mono">
                        {filled ? '✓' : missing ? '!' : '○'} {s.name}
                        <span className="sr-only">{filled ? ', filled' : missing ? ', required, missing' : ', optional'}</span>
                      </Badge>
                    </li>
                  );
                })}
              </ul>
            ) : <p className="text-xs text-muted">This intent needs no slots.</p>}
          </div>
        ) : <p className="text-xs text-muted">No intent yet.</p>}
      </Section>

      <Section title="Slots">
        {ctx.slots.values.length ? (
          <table className="w-full text-xs">
            <thead className="sr-only"><tr><th>Slot</th><th>Value</th><th>Source</th></tr></thead>
            <tbody>
              {ctx.slots.values.map((v) => (
                <tr key={v.name} className="border-b border-border/50 align-top">
                  <th scope="row" className="py-1 pr-2 text-left font-mono font-normal text-muted-2">{v.name}</th>
                  <td className="py-1 pr-2 font-mono break-all">{show(v.value)}</td>
                  <td className="py-1 text-right whitespace-nowrap">
                    <Badge tone={SOURCE_TONE[v.source]} title={v.intent ? `during ${v.intent}` : undefined}>
                      {SOURCE_LABEL[v.source]}{v.turn ? ` · t${v.turn}` : ''}
                    </Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <p className="text-xs text-muted">No slots gathered yet.</p>}
        {ctx.slots.log.length > 0 && (
          <details className="mt-2 text-xs">
            <summary className="cursor-pointer text-muted">Changes ({ctx.slots.log.length})</summary>
            <ol className="mt-1 space-y-0.5 font-mono">
              {[...ctx.slots.log].reverse().map((e, i) => (
                <li key={i}>t{e.turn} {e.slot}: {e.op === 'set' ? `set ${show(e.to)}` : e.op === 'changed' ? `${show(e.from)} → ${show(e.to)}` : `cleared (was ${show(e.from)})`}</li>
              ))}
            </ol>
          </details>
        )}
      </Section>

      <Section title="Recent intents">
        {ctx.intents.recent.length ? (
          <ol className="space-y-2">
            {ctx.intents.recent.map((f) => (
              <li key={`${f.turn}-${f.intent}`} className="rounded-md border border-border p-2 text-xs space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-muted">t{f.turn}</span>
                  <span className="font-mono">{f.intent}</span>
                  {f.outcome && <Badge tone={f.outcome.startsWith('awaiting') ? 'yellow' : 'slate'}>{f.outcome}</Badge>}
                </div>
                {Object.keys(f.extracted).length > 0 && <p className="font-mono text-muted-2 break-all">extracted {Object.entries(f.extracted).map(([k, v]) => `${k}=${show(v)}`).join(', ')}</p>}
                {f.missing.length > 0 && <p className="text-warning">missing {f.missing.join(', ')}</p>}
              </li>
            ))}
          </ol>
        ) : <p className="text-xs text-muted">None yet.</p>}
      </Section>

      <Section title="Tool results">
        {ctx.tool_results.length ? (
          <ul className="space-y-2">
            {ctx.tool_results.map((r, i) => (
              <li key={`${r.turn}-${r.tool}-${i}`} className="rounded-md border border-border p-2 text-xs space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-muted">t{r.turn}</span>
                  <span className="font-mono">{r.tool}</span>
                  {!r.ok ? <Badge tone="red">failed</Badge> : r.write ? <Badge tone="purple">write</Badge> : r.stale ? <Badge tone="yellow">stale</Badge> : <Badge tone="green">fresh</Badge>}
                  {r.fresh_until && !r.stale && <span className="text-[11px] text-muted ml-auto">until {dateTime(r.fresh_until)}</span>}
                </div>
                {r.ok ? <p className="font-mono text-muted-2 break-all">{r.summary || 'ok'}</p> : <p className="text-danger">{r.error}</p>}
                {r.data != null && (
                  <details>
                    <summary className="cursor-pointer text-muted">Data</summary>
                    <pre className="mt-1 max-h-48 overflow-auto rounded bg-surface-2 p-2 text-[11px]">{JSON.stringify(r.data, null, 2)}</pre>
                  </details>
                )}
              </li>
            ))}
          </ul>
        ) : <p className="text-xs text-muted">No tools called yet.</p>}
      </Section>
    </>
  );
}
