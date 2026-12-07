'use client';
// Playground: staff and admins run the agent in a chosen AI mode and see how
// each turn was handled: pipeline stages, raw logs, and the session context.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Settings2, PanelRight } from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can } from '@/lib/auth/roles';
import { useChatSession } from '@/lib/useChatSession';
import { AI_MODES, playground, type AiMode, type ApiMessage, type Overrides, type PlaygroundTurn } from '@/lib/api/turns';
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
import { PipelinePanel, ms } from '@/components/playground/PipelinePanel';
import { LogsPanel } from '@/components/playground/LogsPanel';
import { SessionPanel } from '@/components/playground/SessionPanel';
import { FeedbackBar, type Feedback } from '@/components/playground/FeedbackBar';
import { cn } from '@/lib/cn';

type Turn = {
  key: string;
  userText: string;
  at: number;
  mode: AiMode | null;
  result: PlaygroundTurn;
  view: TurnView;
  feedback: Feedback | null;
};

type InspectorTab = 'pipeline' | 'logs' | 'session';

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
function turnsFromMessages(sessionId: string, messages: ApiMessage[]): Turn[] {
  const byId = new Map(messages.map((m) => [m.id, m]));
  return messages.filter((m) => m.direction === 'out').map((out) => {
    const inbound = out.parent_id ? byId.get(out.parent_id) : undefined;
    const loop = out.meta?.loop;
    const result: PlaygroundTurn = {
      ok: true, session_id: sessionId, inbound, outbound: out, reply: out.message ?? '', intent: out.intent ?? null,
      stage: out.stage ?? null, awaiting: loop?.outcome?.awaiting ?? null, confidence: loop?.route?.confidence ?? null,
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
      return turnsFromMessages(sessionId, ctx.messages || []);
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

  async function send(text: string) {
    setError(null);
    setPending({ text, since: Date.now() });
    abort.current = new AbortController();
    try {
      const r = await playground.turn({
        message: text,
        session_id: sessionId,
        contact_number: sessionId ? null : run.customer?.phone ?? null,
        overrides: overridesFor(run, canPickModels),
      }, abort.current.signal);
      if (r.ok === false && !r.reply) throw new ApiError(500, r.error || 'The agent could not answer');
      const sid = r.session_id;
      const turn: Turn = { key: r.outbound?.id ?? `t_${Date.now()}`, userText: text, at: Date.now(), mode: run.mode, result: r, view: viewTurn(r), feedback: null };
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
    <RunSetup value={run} onChange={setRun} canPickModels={canPickModels} sessionId={sessionId}
      onNewSession={newSession} onReset={resetState} busy={Boolean(pending)} />
  );

  return (
    <div className="h-full grid grid-cols-1 md:grid-cols-[1fr_380px] lg:grid-cols-[272px_1fr_400px]">
      <aside className="hidden lg:block border-r border-border/80 overflow-y-auto scroll-region" aria-label="Run setup">{setup}</aside>

      <section className="flex flex-col min-h-0 min-w-0" aria-label="Conversation">
        <div className="flex items-center gap-2 px-4 py-2 border-b border-border/80 text-xs">
          <Button size="sm" variant="ghost" className="lg:hidden" onClick={() => setShowSetup((v) => !v)} aria-expanded={showSetup}>
            <Settings2 size={14} /> Setup
          </Button>
          <span className="text-muted">Mode</span><Badge tone="brand">{AI_MODES[run.mode].label}</Badge>
          {run.customer && <><span className="text-muted">as</span><Badge className="font-mono">{run.customer.phone}</Badge></>}
          <Button size="sm" variant="ghost" className="md:hidden ml-auto" onClick={() => setShowInspector((v) => !v)} aria-expanded={showInspector}>
            <PanelRight size={14} /> Details
          </Button>
        </div>
        {showSetup && <div className="lg:hidden border-b border-border/80 max-h-[60vh] overflow-y-auto">{setup}</div>}

        <div className="flex-1 min-h-0 overflow-y-auto scroll-region">
          <div className="px-4 py-5 flex flex-col gap-4">
            {history.isLoading && <div className="skeleton h-16 w-2/3" />}
            {!history.isLoading && turns.length === 0 && !pending && (
              <Empty title="Start a test conversation" description="Pick an AI mode and, if you like, a POS customer. Click a reply to inspect how the agent handled it." />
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
                      {t.view.totalMs != null && <span className="tnum">{ms(t.view.totalMs)}</span>}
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
        <Composer onSend={send} disabled={Boolean(pending)} placeholder="Message the agent as a customer"
          quickReplies={last?.view.awaiting === 'confirmation' && !pending ? CONFIRM_REPLIES : undefined} />
      </section>

      <aside
        className={cn('border-l border-border/80 min-h-0 flex-col', showInspector ? 'flex' : 'hidden md:flex')}
        aria-label="Turn details"
      >
        <Tabs<InspectorTab>
          className="flex-1"
          value={tab}
          onChange={setTab}
          tabs={[
            { key: 'pipeline', label: 'Pipeline' },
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
          ) : (
            <LogsPanel turn={current.result} />
          )}
        </Tabs>
      </aside>
    </div>
  );
}
