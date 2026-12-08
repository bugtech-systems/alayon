'use client';
// Playground: staff and admins run the agent in a chosen AI mode and see how
// each turn was handled: pipeline stages, raw logs, and the session context.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Settings2, PanelRight } from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can } from '@/lib/auth/roles';
import { useChatSession } from '@/lib/useChatSession';
import { AI_MODES, playground, type AiMode, type ApiMessage, type Overrides, type PlaygroundTurn, type SessionRow } from '@/lib/api/turns';
import { viewTurn, type TurnView } from '@/lib/pipeline';
import { ApiError } from '@/lib/api/client';
import { Bubble } from '@/components/chat/Bubble';
import { Composer } from '@/components/chat/Composer';
import { Typing } from '@/components/chat/Typing';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Empty } from '@/components/ui/Empty';
import { Tabs } from '@/components/ui/Tabs';
import { DEFAULT_RUN, RunSetup, type RunConfig } from '@/components/playground/RunSetup';
import { PipelinePanel } from '@/components/playground/PipelinePanel';
import { duration } from '@/lib/format';
import { TurnFlow } from '@/components/playground/TurnFlow';
import { LogsPanel } from '@/components/playground/LogsPanel';
import { SessionPanel } from '@/components/playground/SessionPanel';
import { FeedbackBar, type Feedback } from '@/components/playground/FeedbackBar';
import { cn } from '@/lib/cn';
import { readPlaygroundOptions } from '@/lib/playgroundOptions';

type Turn = {
  key: string;
  userText: string;
  at: number;
  mode: AiMode | null;
  result: PlaygroundTurn;
  view: TurnView;
  feedback: Feedback | null;
};

type InspectorTab = 'pipeline' | 'flow' | 'logs' | 'session';

const CONFIRM_REPLIES = [
  { label: 'Yes, go ahead', text: 'Oo, tuloy po' },
  { label: 'No, cancel', text: 'Hindi na po' },
];

function overridesFor(run: RunConfig, canPickModels: boolean): Overrides {
  const o: Overrides = { ...AI_MODES[run.mode].overrides };
  if (run.mode !== 'strict' && run.temperature != null) o.temperature = run.temperature;
  if (run.skipTools) o.skip_tools = true;
  if (canPickModels && run.classifyModel) o.classify_model = run.classifyModel;
  if (canPickModels && run.composeModel) o.compose_model = run.composeModel;
  return o;
}

/** Rebuild turns from stored messages (no trace: the Pipeline tab shows what meta.loop kept). */
function turnsFromMessages(sessionId: string, messages: ApiMessage[], session?: SessionRow): Turn[] {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const outs = messages.filter((m) => m.direction === 'out');
  return outs.map((out, i) => {
    const inbound = out.parent_id ? byId.get(out.parent_id) : undefined;
    const loop = out.meta?.loop;
    const result: PlaygroundTurn = {
      ok: true, session_id: sessionId, inbound, outbound: out, reply: out.message ?? '', intent: out.intent ?? null,
      // The live session row belongs to the latest turn (its pending action, slots, awaiting).
      session: i === outs.length - 1 ? session : undefined,
      stage: out.stage ?? null, awaiting: loop?.outcome?.awaiting ?? null, confidence: loop?.route?.confidence ?? null,
      next_intent: out.meta?.prediction?.intent ?? null,
      prediction: out.meta?.prediction,
    };
    const fb = out.meta?.feedback;
    return {
      key: out.id, userText: inbound?.message ?? '', at: Number(inbound?.created_at ?? out.created_at), mode: null, result,
      view: viewTurn(result), feedback: fb === 'up' || fb === 'down' || fb === 'correction' ? { kind: fb } : null,
    };
  });
}

export default function PlaygroundPage() {
  const { session } = useAuth();
  const role = session?.user.role;
  const tenant = session?.user.tenant_id;
  const canPickModels = can(role, 'models.override');
  const canEditSession = can(role, 'session.edit');
  const canPromote = can(role, 'memory.edit');
  const { sessionId, setSessionId } = useChatSession('playground', tenant);
  const qc = useQueryClient();
  const turnsKey = (sid: string | null) => ['pg-turns', tenant, sid] as const;

  const history = useQuery({
    queryKey: turnsKey(sessionId),
    queryFn: async () => {
      if (!sessionId) return [] as Turn[];
      const ctx = await playground.context(sessionId);
      return turnsFromMessages(sessionId, ctx.messages || [], ctx.session);
    },
    enabled: Boolean(session),
    staleTime: Infinity,
  });
  const turns = useMemo(() => history.data ?? [], [history.data]);

  const [run, setRun] = useState<RunConfig>(DEFAULT_RUN);
  const [pending, setPending] = useState<{ text: string; since: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [tab, setTab] = useState<InspectorTab>('pipeline');
  const [ctxVersion, setCtxVersion] = useState(0);
  const [showSetup, setShowSetup] = useState(false);
  const [showInspector, setShowInspector] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => { bottom.current?.scrollIntoView({ block: 'end' }); }, [turns.length, pending]);

  const current = turns.find((t) => t.key === selected) ?? turns.at(-1) ?? null;
  const last = turns.at(-1);
  const requestedSlots = last?.result.outbound?.meta?.loop?.outcome?.requested_slots ?? [];
  // A POS write waiting for the customer's yes: show what will happen, with Confirm and Cancel.
  const pendingAction = last?.view.awaiting === 'confirmation' ? last.result.session?.pending_action ?? null : null;
  const nextIntent = last && !last.view.awaiting && last.view.nextIntent !== last.view.intent
    && ['classifier', 'intent_transition', 'rag_transition'].includes(last.result.prediction?.source ?? '')
    ? last.view.nextIntent : null;

  async function send(text: string) {
    setError(null);
    setPending({ text, since: eventTime() });
    abort.current = new AbortController();
    try {
      const options = readPlaygroundOptions(tenant ?? '');
      const r = await playground.turn({
        message: text,
        session_id: sessionId,
        contact_number: sessionId ? null : run.customer?.phone ?? null,
        overrides: overridesFor(options, canPickModels),
      }, abort.current.signal);
      if (r.ok === false && !r.reply) throw new ApiError(500, r.error || 'The agent could not answer');
      const sid = r.session_id;
      const at = eventTime();
      const turn: Turn = { key: r.outbound?.id ?? `t_${at}`, userText: text, at, mode: options.mode, result: r, view: viewTurn(r), feedback: null };
      qc.setQueryData<Turn[]>(turnsKey(sid), (old) => [...(sid === sessionId ? old ?? turns : []), turn]);
      if (sid && sid !== sessionId) setSessionId(sid);
      setSelected(null);
      setCtxVersion((v) => v + 1);
    } catch (e) {
      if ((e as Error).name === 'AbortError') setError('Stopped waiting. The agent may still finish; reload the session to see it.');
      else setError(e instanceof ApiError ? e.message : 'The turn failed. Check that the AI API is running.');
    } finally {
      setPending(null);
      abort.current = null;
    }
  }

  function newSession() {
    setSessionId(null);
    setSelected(null);
    setError(null);
  }

  async function resetState() {
    if (!sessionId) return;
    try {
      await playground.reset(sessionId);
      setCtxVersion((v) => v + 1);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not reset the session');
    }
  }

  function setFeedback(key: string, f: Feedback) {
    qc.setQueryData<Turn[]>(turnsKey(sessionId), (old) => old?.map((t) => (t.key === key ? { ...t, feedback: f } : t)));
  }

  const setup = (
    <RunSetup value={run} onChange={setRun} sessionId={sessionId}
      onNewSession={newSession} onReset={resetState} busy={Boolean(pending)} />
  );

  return (
    <div className="h-full grid grid-cols-1 lg:grid-cols-[1fr_380px] xl:grid-cols-[272px_1fr_400px]">
      <aside className="hidden xl:block border-r border-border/80 overflow-y-auto scroll-region" aria-label="Run setup">{setup}</aside>

      <section className="flex flex-col min-h-0 min-w-0" aria-label="Conversation">
        <div className="flex items-center gap-2 px-4 py-2 border-b border-border/80 text-xs">
          <Button size="sm" variant="ghost" className="xl:hidden" onClick={() => setShowSetup((v) => !v)} aria-expanded={showSetup}>
            <Settings2 size={14} /> Setup
          </Button>
          {run.customer && <><span className="text-muted">as</span><Badge className="font-mono">{run.customer.phone}</Badge></>}

          <Button size="sm" variant="ghost" className="lg:hidden" onClick={() => setShowInspector((v) => !v)} aria-expanded={showInspector}>
            <PanelRight size={14} /> Details
          </Button>
        </div>
        {showSetup && <div className="xl:hidden border-b border-border/80 max-h-[60vh] overflow-y-auto">{setup}</div>}


        <div className="flex-1 min-h-0 overflow-y-auto scroll-region">
          <div className="px-4 py-5 flex flex-col gap-4">
            {history.isLoading && <div className="skeleton h-16 w-2/3" />}
            {!history.isLoading && turns.length === 0 && !pending && (
              <Empty title="Start a test conversation" description="Choose a POS customer if needed. Click a reply to inspect how the agent handled it." />
            )}
            {turns.map((t) => (
              <div key={t.key} className="flex flex-col gap-2">
                {t.userText && <Bubble direction="in" text={t.userText} at={t.at} />}
                <Bubble
                  direction="out"
                  text={t.result.reply ?? ''}
                  at={t.result.outbound?.created_at}
                  selected={current?.key === t.key}
                  onSelect={() => { setSelected(t.key); setShowInspector(true); }}
                  footer={
                    <>
                      {t.view.intent && <span className="font-mono">{t.view.intent}</span>}
                      {t.view.confidence != null && <span className="tnum">{t.view.confidence.toFixed(2)}</span>}
                      {t.view.totalMs != null && <span className="tnum">{duration(t.view.totalMs)}</span>}
                      {t.mode && <span>{AI_MODES[t.mode].label}</span>}
                      {t.result.held_for_review && <Badge tone="yellow">held for review</Badge>}
                    </>
                  }
                >
                  {t.view.messageId && (
                    <FeedbackBar messageId={t.view.messageId} intent={t.view.intent} scope={t.view.scope} reply={t.result.reply ?? ''}
                      canPromote={canPromote} value={t.feedback} onSaved={(f) => setFeedback(t.key, f)} />
                  )}
                </Bubble>
              </div>
            ))}
            {pending && <Bubble direction="in" text={pending.text} />}
            {pending && <Typing since={pending.since} onStop={() => abort.current?.abort()} />}
            {error && <p role="alert" className="self-center text-xs text-danger">{error}</p>}
            <div ref={bottom} />
          </div>
        </div>
        {last && !pending && (last.view.awaiting || nextIntent) && (
          <aside className="border-t border-border px-3 py-2 text-xs" aria-label="Conversation checklist">
            <h3 className="mb-1 font-medium">Conversation checklist</h3>
            <ul className="flex flex-wrap gap-x-4 gap-y-1">
              {last.view.intent && <li><span aria-hidden="true">✓ </span>Intent selected: {last.view.intent.replaceAll('_', ' ')}</li>}
              {last.view.awaiting === 'confirmation' && <li><span aria-hidden="true">○ </span>Waiting for your confirmation</li>}
              {last.view.awaiting === 'slots' && (requestedSlots.length > 0
                ? requestedSlots.map((slot) => <li key={slot}><span aria-hidden="true">○ </span>Needed: {slot.replaceAll('_', ' ')}</li>)
                : <li><span aria-hidden="true">○ </span>Waiting for the details requested above</li>)}
              {nextIntent && <li><span aria-hidden="true">→ </span>Suggested next intent: {nextIntent.replaceAll('_', ' ')}</li>}
            </ul>
          </aside>
        )}
        {last?.view.awaiting === 'slots' && requestedSlots.length > 0 && (
          <form key={last.key} className="flex flex-wrap items-end gap-2 border-t border-border p-3" onSubmit={(event) => {
            event.preventDefault();
            if (pending) return;
            const fields = new FormData(event.currentTarget);
            const values = requestedSlots.map((slot) => [slot, String(fields.get(slot) ?? '').trim()] as const);
            if (values.some(([, value]) => !value)) return;
            void send(values.map(([slot, value]) => `${slot}: ${value}`).join('\n'));
          }}>
            {requestedSlots.map((slot) => (
              <label key={slot} className="flex min-w-32 flex-1 flex-col gap-1 text-xs">
                {slot.replaceAll('_', ' ')}
                <input name={slot} required maxLength={250} disabled={Boolean(pending)} autoComplete="off"
                  className="rounded border border-border bg-transparent px-2 py-1.5 text-sm" />
              </label>
            ))}
            <Button type="submit" size="sm" disabled={Boolean(pending)}>Send details</Button>
          </form>
        )}
        {pendingAction && !pending && (
          <aside className="border-t border-border p-3 text-xs space-y-2" aria-label="Confirmation">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-medium">Check before the agent goes ahead</h3>
              {pendingAction.tool && <Badge tone="yellow" className="font-mono">{pendingAction.tool} · writes to POS</Badge>}
            </div>
            <p className="text-muted">The reply above is the quote. Nothing is written to the POS until the customer says yes.</p>
            {pendingAction.args && Object.keys(pendingAction.args).length > 0 && (
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
                {Object.entries(pendingAction.args).filter(([k, v]) => !k.endsWith('_id') && v != null && v !== '').slice(0, 8).map(([k, v]) => (
                  <div key={k} className="contents"><dt className="text-muted-2">{k.replaceAll('_', ' ')}</dt><dd className="font-mono break-all">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd></div>
                ))}
              </dl>
            )}
            <div className="flex gap-2">
              {CONFIRM_REPLIES.map((r, i) => (
                <Button key={r.text} size="sm" variant={i === 0 ? 'primary' : 'secondary'} title={`Sends: ${r.text}`} onClick={() => void send(r.text)}>{r.label}</Button>
              ))}
              <span className="self-center text-muted-2">Or type a change, like a different quantity.</span>
            </div>
          </aside>
        )}
        <Composer onSend={send} disabled={Boolean(pending)} placeholder="Message the agent as a customer"
          quickReplies={last?.view.awaiting === 'confirmation' && !pending && !pendingAction ? CONFIRM_REPLIES : undefined} />
      </section>

      {showInspector && (
        <button type="button" className="lg:hidden fixed inset-0 z-30 bg-black/50" aria-label="Close turn details" onClick={() => setShowInspector(false)} />
      )}
      {/* Below lg the inspector is a drawer over the conversation; from lg it is a column. */}
      <aside
        className={cn(
          'min-h-0 flex-col bg-surface',
          'fixed inset-y-0 right-0 z-40 w-full max-w-md border-l border-border shadow-[var(--shadow-1)]',
          'lg:static lg:z-auto lg:max-w-none lg:shadow-none lg:border-border/80 lg:flex',
          showInspector ? 'flex' : 'hidden',
        )}
        aria-label="Turn details"
        onKeyDown={(e) => { if (e.key === 'Escape') setShowInspector(false); }}
      >
        <div className="lg:hidden flex items-center justify-between px-3 py-2 border-b border-border">
          <span className="text-sm font-medium">Turn details</span>
          <Button size="sm" variant="ghost" onClick={() => setShowInspector(false)}>Close</Button>
        </div>
        <Tabs<InspectorTab>
          className="flex-1"
          value={tab}
          onChange={setTab}
          tabs={[
            { key: 'pipeline', label: 'Pipeline' },
            { key: 'flow', label: 'Flow' },
            { key: 'logs', label: 'Logs' },
            { key: 'session', label: 'Session context' },
          ]}
        >
          {tab === 'session' ? (
            <SessionPanel sessionId={sessionId} canEdit={canEditSession} version={ctxVersion} />
          ) : !current ? (
            <Empty title="No turn selected" description="Send a message, then click a reply to see its details." />
          ) : tab === 'pipeline' ? (
            <PipelinePanel view={current.view} />
          ) : tab === 'flow' ? (
            <TurnFlow view={current.view} />
          ) : (
            <LogsPanel turn={current.result} />
          )}
        </Tabs>
      </aside>
    </div>
  );
}

function eventTime() {
  return Date.now();
}
