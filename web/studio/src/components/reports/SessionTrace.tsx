'use client';
// Intent sequence tracing for one session: every message in order, each reply's intent (and where
// it changed), how it was picked, the loop stages it ran, its tools, and every tool call's input,
// steps and output. Reads GET /analytics/loop/sessions/:id/trace.
import { Fragment, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight } from 'lucide-react';
import { api } from '@/lib/api/client';
import { Card, CardBody, CardTitle } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Loading } from '@/components/ui/State';
import { dateTime, duration, words } from '@/lib/format';
import { STATUS } from '@/components/reports/charts';
import { ToolCallDetail } from '@/components/models/ToolCallDetail';
import type { ToolStep } from '@/lib/api/studio';

type ToolCall = {
  id: string; tool: string; ok: boolean | null; error?: string | null; message?: string | null; args?: unknown; result?: unknown;
  steps?: ToolStep[] | null; duration_ms?: number | null; created_at: number | string;
};
type TraceStep = {
  id: string; direction: 'in' | 'out'; text: string | null; created_at: number;
  intent?: string | null; stage?: string | null; outcome?: 'answered' | 'asked' | 'fallback'; intent_changed?: boolean; from_intent?: string | null;
  confidence?: number | null; routed_by?: string | null; mode?: string | null; channel?: string | null;
  stages?: { stage: string; ms: number | null; label: string }[]; tools?: { tool?: string; ok?: boolean; error?: string | null; write?: boolean }[];
  guards?: string[]; total_ms?: number | null; recorded?: boolean;
};
type Trace = {
  session_id: string; started_at: number; ended_at: number; messages_in: number; replies: number;
  intents: string[]; sequence: string[]; steps: TraceStep[]; tool_calls: ToolCall[];
};

export function SessionTrace({ sessionId, onTurn, onClose }: { sessionId: string; onTurn?: (id: string) => void; onClose: () => void }) {
  const trace = useQuery({
    queryKey: ['loop-reports', 'session-trace', sessionId],
    queryFn: ({ signal }) => api<Trace>(`/analytics/loop/sessions/${encodeURIComponent(sessionId)}/trace`, { signal }),
  });
  const [openCall, setOpenCall] = useState<string | null>(null);
  const t = trace.data;
  // Tool calls belong to the reply that came after them.
  const callsFor = (step: TraceStep, prevAt: number) => (t?.tool_calls ?? []).filter((c) => {
    const at = Number(c.created_at);
    return at >= prevAt - 1_000 && at <= step.created_at + 1_000;
  });

  return (
    <Card data-anchor="reports/session-trace">
      <CardTitle title="Session trace"
        sub={t ? `${t.messages_in} message${t.messages_in === 1 ? '' : 's'} in, ${t.replies} repl${t.replies === 1 ? 'y' : 'ies'}, ${dateTime(t.started_at)} to ${dateTime(t.ended_at)}` : 'Every message, intent, stage and tool call of this session, in order.'}
        actions={<Button size="sm" variant="ghost" onClick={onClose}>Close</Button>} />
      <CardBody className="space-y-4">
        {trace.isLoading ? <Loading rows={3} /> : trace.isError || !t ? <p className="text-sm text-muted">This session could not be loaded.</p> : <>
          <div>
            <h3 className="mb-1 text-xs text-muted">Intent sequence</h3>
            {t.sequence.length ? (
              <ol className="flex flex-wrap items-center gap-1.5" aria-label="Intent sequence">
                {t.sequence.map((name, i) => (
                  <Fragment key={`${name}-${i}`}>
                    {i > 0 && <ArrowRight size={12} className="text-muted" aria-hidden />}
                    <li><Badge tone="brand" className="font-mono">{words(name)}</Badge></li>
                  </Fragment>
                ))}
              </ol>
            ) : <p className="text-xs text-muted">No intent recorded.</p>}
          </div>

          <ol className="relative space-y-2 border-l border-border pl-4">
            {t.steps.map((s, i) => {
              if (s.direction === 'in') {
                return (
                  <li key={s.id} className="text-sm">
                    <span className="absolute -left-[5px] mt-1.5 h-2.5 w-2.5 rounded-full bg-surface-3" aria-hidden />
                    <p className="text-[11px] text-muted">Customer, {dateTime(s.created_at)}</p>
                    <p className="whitespace-pre-wrap rounded-lg border border-border bg-surface-2 px-3 py-2">{s.text || '(empty message)'}</p>
                  </li>
                );
              }
              const prevAt = t.steps[i - 1]?.created_at ?? s.created_at;
              const calls = callsFor(s, prevAt);
              const status = STATUS[s.outcome ?? 'answered'];
              return (
                <li key={s.id} className="text-sm">
                  <span className="absolute -left-[5px] mt-1.5 h-2.5 w-2.5 rounded-full" style={{ background: status.color }} aria-hidden />
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                    <span>Agent, {dateTime(s.created_at)}</span>
                    {s.intent_changed && <Badge tone="yellow">intent changed{ s.from_intent ? `: ${words(s.from_intent)} →` : ''} {words(s.intent)}</Badge>}
                    {!s.intent_changed && s.intent && <Badge tone="brand" className="font-mono">{words(s.intent)}</Badge>}
                    {s.confidence != null && <span>confidence {Number(s.confidence).toFixed(2)}</span>}
                    {s.routed_by && <span>picked by {words(s.routed_by)}</span>}
                    {s.mode && <span>{s.mode}</span>}
                    {s.channel && <span>{words(s.channel)}</span>}
                    <span style={{ color: status.color }}>{status.icon} {status.label}</span>
                    {s.total_ms != null && <span>{duration(s.total_ms)}</span>}
                    {!s.recorded && <Badge>no loop record</Badge>}
                    {onTurn && s.recorded && <button type="button" className="underline" onClick={() => onTurn(s.id)}>Flowchart</button>}
                  </div>
                  <p className="whitespace-pre-wrap rounded-lg border border-border px-3 py-2">{s.text || '(no reply text)'}</p>
                  {!!s.stages?.length && (
                    <ol className="mt-1 flex flex-wrap gap-1" aria-label="Loop stages">
                      {s.stages.map((st, k) => <li key={k}><Badge title={st.ms != null ? `${st.ms} ms` : undefined}>{k + 1}. {st.stage}: {st.label}</Badge></li>)}
                    </ol>
                  )}
                  {!!s.guards?.length && <p className="mt-1 text-[11px] text-warning">Checks: {s.guards.map(words).join(', ')}</p>}
                  {calls.length > 0 && (
                    <ul className="mt-1 space-y-1">
                      {calls.map((c) => (
                        <li key={c.id} className="rounded-md border border-border">
                          <button type="button" aria-expanded={openCall === c.id} className="flex w-full flex-wrap items-center gap-1.5 px-2 py-1 text-left text-xs"
                            onClick={() => setOpenCall(openCall === c.id ? null : c.id)}>
                            <span className="font-mono">{c.tool}</span>
                            <Badge tone={c.ok === false ? 'red' : 'green'}>{c.ok === false ? 'failed' : 'ok'}</Badge>
                            <span className="truncate text-muted">{c.ok === false ? c.error || c.message : c.message}</span>
                            {c.duration_ms != null && <span className="ml-auto text-muted">{duration(c.duration_ms)}</span>}
                          </button>
                          {openCall === c.id && <div className="border-t border-border p-2">
                            <ToolCallDetail args={c.args} steps={c.steps} message={c.message} data={c.result} error={c.error} ok={c.ok ?? undefined} />
                          </div>}
                        </li>
                      ))}
                    </ul>
                  )}
                  {!calls.length && !!s.tools?.length && (
                    <p className="mt-1 text-[11px] text-muted">Tools: {s.tools.map((x) => `${x.tool}${x.ok === false ? ' (failed)' : ''}`).join(', ')} (no detailed log: called before the Tool log kept details)</p>
                  )}
                </li>
              );
            })}
          </ol>
        </>}
      </CardBody>
    </Card>
  );
}
