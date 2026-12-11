'use client';
// Playground: staff and admins run the agent in a chosen AI mode and see how
// each turn was handled: pipeline stages, raw logs, and the session context.
// One top bar holds the conversation picker, the AI mode and the agent button; while a turn
// runs, the chat shows each step live (stages and tool calls).
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can } from '@/lib/auth/roles';
import { useChatSession } from '@/lib/useChatSession';
import { AI_MODES, playground, type AiMode, type ApiMessage, type Overrides, type PlaygroundTurn, type SessionRow, type SlotDef, type TurnContext, type TurnProgress } from '@/lib/api/turns';
import { viewTurn, type TurnView } from '@/lib/pipeline';
import { ApiError } from '@/lib/api/client';
import { Bubble } from '@/components/chat/Bubble';
import { Composer } from '@/components/chat/Composer';
import { LiveStatus, TurnSteps } from '@/components/chat/LiveStatus';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Empty } from '@/components/ui/Empty';
import { Tabs } from '@/components/ui/Tabs';
import { DEFAULT_RUN, type RunConfig } from '@/components/playground/RunSetup';
import { TopBar } from '@/components/playground/TopBar';
import { PipelinePanel } from '@/components/playground/PipelinePanel';
import { duration } from '@/lib/format';
import { TurnFlow } from '@/components/playground/TurnFlow';
import { LogsPanel } from '@/components/playground/LogsPanel';
import { SessionPanel } from '@/components/playground/SessionPanel';
import { ContextPanel } from '@/components/playground/ContextPanel';
import { FeedbackBar, type Feedback } from '@/components/playground/FeedbackBar';
import { cn } from '@/lib/cn';
import { readPlaygroundOptions, savePlaygroundOptions } from '@/lib/playgroundOptions';
import { Alternatives } from '@/components/playground/Alternatives';
import { SlotCard } from '@/components/playground/cards/SlotCard';
import { ConfirmCard, CONFIRM_REPLIES } from '@/components/playground/cards/ConfirmCard';
import { ChoiceCard } from '@/components/playground/cards/ChoiceCard';
import { NextStepsCard } from '@/components/playground/cards/NextStepsCard';

type Turn = {
  key: string;
  userText: string;
  at: number;
  mode: AiMode | null;
  result: PlaygroundTurn;
  view: TurnView;
  feedback: Feedback | null;
  promoted?: boolean;
};

type InspectorTab = 'pipeline' | 'flow' | 'context' | 'logs' | 'session';

const QUICK_CONFIRM = [
  { label: 'Yes, go ahead', text: CONFIRM_REPLIES.yes },
  { label: 'No, cancel', text: CONFIRM_REPLIES.no },
];
/** Below this the agent is unsure enough to ask "Which did you mean?" when the intent sets no threshold. */
const DEFAULT_THRESHOLD = 0.55;

function slotDefs(schema: unknown): SlotDef[] {
  let list = schema;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { return []; } }
  if (list && typeof list === 'object' && !Array.isArray(list) && Array.isArray((list as { slots?: unknown }).slots)) list = (list as { slots: unknown[] }).slots;
  return Array.isArray(list) ? list.map((d) => (typeof d === 'string' ? { name: d } : d as SlotDef)).filter((d) => d?.name) : [];
}

function overridesFor(run: RunConfig, canPickModels: boolean): Overrides {
  // The API expands the AI mode into its overrides (api/src/langchain/turnPolicy.js AI_MODES).
  const o: Overrides = { ai_mode: run.mode };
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
      promoted: Boolean(out.rag_promoted_id),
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
  // Re-runs, alternatives and intent picks are training: trainers, managers and owners.
  const canTrain = role === 'owner' || role === 'manager' || role === 'trainer';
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

  // The AI mode and run options start from what this browser last used for the store.
  const [run, setRunState] = useState<RunConfig>(() => (tenant ? readPlaygroundOptions(tenant) : DEFAULT_RUN));
  const [runStore, setRunStore] = useState(tenant);
  if (runStore !== tenant) { setRunStore(tenant); setRunState(tenant ? readPlaygroundOptions(tenant) : DEFAULT_RUN); }
  const setRun = (next: RunConfig) => { setRunState(next); if (tenant) savePlaygroundOptions(tenant, next); };
  const [pending, setPending] = useState<{ text: string; since: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [tab, setTab] = useState<InspectorTab>('pipeline');
  const [ctxVersion, setCtxVersion] = useState(0);
  const [progress, setProgress] = useState<TurnProgress[]>([]);
  const [showInspector, setShowInspector] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => { bottom.current?.scrollIntoView({ block: 'end' }); }, [turns.length, pending]);

  const intents = useQuery({ queryKey: ['pg-intents'], queryFn: playground.intents, enabled: Boolean(session), staleTime: 300_000 });
  const intentByName = useMemo(() => new Map((intents.data?.intents ?? []).map((i) => [i.name, i])), [intents.data]);
  const picks = useQuery({
    queryKey: ['pg-suggestions', tenant, sessionId],
    queryFn: () => playground.sessionSuggestions(sessionId!),
    enabled: Boolean(sessionId),
  });
  const thresholdOf = (intent: string | null) => {
    const v = intent ? Number(intentByName.get(intent)?.confidence_threshold) : NaN;
    return Number.isFinite(v) && v > 0 && v < 1 ? v : DEFAULT_THRESHOLD;
  };

  const current = turns.find((t) => t.key === selected) ?? turns.at(-1) ?? null;
  const last = turns.at(-1);
  const requestedSlots = last?.view.requestedSlots ?? [];
  const lastIntent = last?.view.intent ?? null;
  const lastDefs = new Map(slotDefs(lastIntent ? intentByName.get(lastIntent)?.slot_schema : null).map((d) => [d.name, d]));
  // A POS write waiting for the customer's yes: show what will happen, with Confirm and Cancel.
  const pendingAction = last?.view.awaiting === 'confirmation' ? last.result.session?.pending_action ?? null : null;
  // Only the latest turn can run again, and never one that wrote to the POS.
  const rerunBlock = (t: Turn | null) => !t ? 'No turn' : t.key !== last?.key ? 'Only the latest turn can run again with another intent.'
    : t.view.tools.some((c) => c.write && c.ok) ? 'This turn changed POS data, so it cannot run again.' : null;
  const lastUnsure = last && !last.view.forced && last.view.candidates.length > 1
    && (last.view.ambiguous || (last.view.confidence != null && last.view.confidence < thresholdOf(last.view.intent)));
  const nextIntent = last && !last.view.awaiting && last.view.nextIntent !== last.view.intent
    && ['classifier', 'intent_transition', 'rag_transition'].includes(last.result.prediction?.source ?? '')
    ? last.view.nextIntent : null;

  async function send(text: string) {
    setError(null);
    setNotice(null);
    setPending({ text, since: eventTime() });
    setProgress([]);
    abort.current = new AbortController();
    try {
      const options = run;
      const r = await playground.turnLive({
        message: text,
        session_id: sessionId,
        contact_number: sessionId ? null : run.customer?.phone ?? null,
        overrides: overridesFor(options, canPickModels),
      }, (p) => setProgress((all) => [...all, p]), abort.current.signal);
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

  /** Run the latest turn again with the intent the trainer chose; the old reply is replaced in the thread. */
  async function rerun(turn: Turn, intent: string) {
    if (!turn.view.messageId || pending) return;
    setError(null);
    setPending({ text: turn.userText, since: eventTime() });
    abort.current = new AbortController();
    try {
      const options = run;
      const r = await playground.rerun(turn.view.messageId, { intent, overrides: overridesFor(options, canPickModels) }, abort.current.signal);
      if (r.ok === false && !r.reply) throw new ApiError(500, r.error || 'The agent could not answer');
      const at = eventTime();
      const next: Turn = { key: r.outbound?.id ?? `t_${at}`, userText: turn.userText, at, mode: options.mode, result: r, view: viewTurn(r), feedback: null };
      qc.setQueryData<Turn[]>(turnsKey(sessionId), (old) => [...(old ?? turns).filter((t) => t.key !== turn.key), next]);
      setSelected(null);
      setCtxVersion((v) => v + 1);
      void qc.invalidateQueries({ queryKey: ['pg-suggestions', tenant, sessionId] });
      if (r.suggestion_id) setNotice(`Ran again as ${intent.replaceAll('_', ' ')}. The pick is waiting in Review.`);
    } catch (e) {
      if ((e as Error).name === 'AbortError') setError('Stopped waiting. The agent may still finish; reload the session to see it.');
      else setError(e instanceof ApiError ? e.message : 'The re-run failed. Check that the AI API is running.');
    } finally {
      setPending(null);
      abort.current = null;
    }
  }

  function newSession() {
    setSessionId(null);
    setSelected(null);
    setError(null);
    setNotice(null);
  }

  function pickSession(id: string) {
    setSessionId(id);
    setSelected(null);
    setError(null);
    setNotice(null);
    setCtxVersion((v) => v + 1);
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

  return (
    <div className="h-full grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_380px] xl:grid-cols-[minmax(0,1fr)_420px]">
      <section className="flex flex-col min-h-0 min-w-0" aria-label="Conversation">
        <TopBar run={run} setRun={setRun} sessionId={sessionId} onPickSession={pickSession} onNewSession={newSession}
          onReset={() => void resetState()} busy={Boolean(pending)} canPickModels={canPickModels} canEditAgent={can(role, 'system.manage')}
          onDetails={() => setShowInspector((v) => !v)} detailsOpen={showInspector} version={turns.length} />
        {run.customer && (
          <p className="px-4 py-1.5 text-[11px] text-muted border-b border-border/60">
            Talking as <span className="font-medium text-foreground">{run.customer.first_name || 'customer'}</span> <span className="font-mono">{run.customer.phone}</span>
          </p>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto scroll-region">
          <div className="mx-auto w-full max-w-3xl px-3 sm:px-4 py-5 flex flex-col gap-4">
            {history.isLoading && <div className="skeleton h-16 w-2/3" />}
            {!history.isLoading && turns.length === 0 && !pending && (
              <Empty title="Start a test conversation" description="Pick the AI mode above and send a message as a customer. Each reply shows the steps the agent took; tap it for the full details." />
            )}
            {turns.map((t) => {
              const isLast = t.key === last?.key && !pending;
              const tPicks = t.view.messageId ? picks.data?.by_message[t.view.messageId] ?? [] : [];
              return (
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
                    <div className="w-full space-y-1">
                      <TurnSteps pipeline={t.view.pipeline.map((p) => ({ stage: String(p.stage), ms: p.ms }))}
                        tools={t.view.tools.map((c) => ({ tool: c.tool, ok: c.ok, write: c.write, ms: c.ms }))}
                        onOpen={() => { setSelected(t.key); setShowInspector(true); setTab('pipeline'); }} />
                      <FeedbackBar messageId={t.view.messageId} intent={t.view.intent} scope={t.view.scope} reply={t.result.reply ?? ''}
                        canPromote={canPromote} value={t.feedback} promotedInitially={t.promoted}
                        onSaved={(f) => { setFeedback(t.key, f); void qc.invalidateQueries({ queryKey: ['pg-suggestions', tenant, sessionId] }); }} />
                      {canTrain && t.view.awaiting !== 'confirmation' && (
                        <Alternatives messageId={t.view.messageId}
                          initial={t.result.outbound?.meta?.alternatives}
                          initialPick={tPicks.some((p) => p.kind === 'preferred_reply') ? t.result.outbound?.meta?.picked_alternative ?? null : null}
                          onPicked={() => void qc.invalidateQueries({ queryKey: ['pg-suggestions', tenant, sessionId] })} />
                      )}
                      {tPicks.length > 0 && (
                        <p className="px-1 text-[11px] text-muted-2">
                          {tPicks.map((p) => p.kind === 'intent_example' ? `Intent pick: ${p.intent}` : p.kind === 'preferred_reply' ? 'Preferred reply' : 'Corrected reply').join(', ')}
                          {' '}· {tPicks.every((p) => p.status === 'approved') ? 'approved' : 'waiting for review'}
                        </p>
                      )}
                    </div>
                  )}
                </Bubble>
                {isLast && canTrain && lastUnsure && (
                  <ChoiceCard candidates={t.view.candidates} busy={Boolean(pending)} onPick={(intent) => void rerun(t, intent)}
                    reason={t.view.ambiguous ? 'The agent found more than one likely intent.' : `Confidence ${t.view.confidence?.toFixed(2)} is below ${thresholdOf(t.view.intent).toFixed(2)}.`} />
                )}
                {isLast && t.view.awaiting === 'slots' && requestedSlots.length > 0 && (
                  <SlotCard key={t.key} slots={requestedSlots} defs={lastDefs} busy={Boolean(pending)} onSubmit={(text) => void send(text)} />
                )}
                {isLast && pendingAction && <ConfirmCard action={pendingAction} busy={Boolean(pending)} onSend={(text) => void send(text)} />}
                {isLast && (t.view.awaiting || nextIntent) && (
                  <NextStepsCard intent={t.view.intent} awaiting={t.view.awaiting} requested={requestedSlots}
                    nextIntent={nextIntent} busy={Boolean(pending)} onSend={(text) => void send(text)} />
                )}
              </div>
              );
            })}
            {pending && <Bubble direction="in" text={pending.text} />}
            {pending && <LiveStatus since={pending.since} events={progress} onStop={() => abort.current?.abort()} />}
            {error && <p role="alert" className="self-center text-xs text-danger">{error}</p>}
            {notice && !error && <p role="status" className="self-center text-xs text-muted">{notice}</p>}
            <div ref={bottom} />
          </div>
        </div>
        <Composer onSend={send} disabled={Boolean(pending)} placeholder="Message the agent as a customer"
          quickReplies={last?.view.awaiting === 'confirmation' && !pending && !pendingAction ? QUICK_CONFIRM : undefined} />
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
            { key: 'context', label: 'Context' },
            { key: 'logs', label: 'Logs' },
            { key: 'session', label: 'Session' },
          ]}
        >
          {tab === 'session' ? (
            <SessionPanel sessionId={sessionId} canEdit={canEditSession} version={ctxVersion} />
          ) : tab === 'context' ? (
            <ContextPanel sessionId={sessionId} version={ctxVersion}
              turnContext={((current?.result.trace as { context?: { input?: TurnContext } } | undefined)?.context?.input) ?? null} />
          ) : !current ? (
            <Empty title="No turn selected" description="Send a message, then click a reply to see its details." />
          ) : tab === 'pipeline' ? (
            <PipelinePanel view={current.view} threshold={thresholdOf(current.view.intent)} busy={Boolean(pending)}
              onRerun={canTrain && !rerunBlock(current) ? (intent) => void rerun(current, intent) : undefined}
              rerunNote={canTrain ? rerunBlock(current) : null} />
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
