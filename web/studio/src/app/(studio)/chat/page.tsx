'use client';
// Chat: a plain chat with this store's agent, for staff testing and customers.
// The only feedback is thumbs up or down on a reply. Training happens in the Playground.
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MessageSquarePlus, RefreshCw, ThumbsDown, ThumbsUp } from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthProvider';
import { useChatSession } from '@/lib/useChatSession';
import { chatView, type ChatMessage } from '@/lib/api/turns';
import { ApiError } from '@/lib/api/client';
import { Bubble } from '@/components/chat/Bubble';
import { Composer } from '@/components/chat/Composer';
import { LiveStatus } from '@/components/chat/LiveStatus';
import type { TurnProgress } from '@/lib/api/turns';
import { Button } from '@/components/ui/Button';
import { Empty } from '@/components/ui/Empty';
import { Input } from '@/components/ui/Input';
import { Loading, LoadError } from '@/components/ui/State';
import { cn } from '@/lib/cn';

const CONFIRM_REPLIES = [
  { label: 'Yes, go ahead', text: 'Oo, tuloy po' },
  { label: 'No, cancel', text: 'Hindi na po' },
];

/** Start time of a pending reply (outside the component: reading the clock is not render work). */
const stamp = () => Date.now();

export default function ChatPage() {
  const { session, currentStore } = useAuth();
  const tenant = session?.user.tenant_id;
  const { sessionId, setSessionId } = useChatSession('chat', tenant);
  const qc = useQueryClient();
  const key = ['chat-view', tenant, sessionId] as const;

  const history = useQuery({
    queryKey: key,
    queryFn: async () => (sessionId ? (await chatView.messages(sessionId)).messages : []),
    enabled: Boolean(session),
  });
  const messages: ChatMessage[] = history.data ?? [];
  const detailsKey = ['chat-details', tenant, sessionId] as const;
  const details = useQuery({
    queryKey: detailsKey,
    queryFn: ({ signal }) => chatView.details(sessionId!, signal),
    enabled: Boolean(session && sessionId),
  });
  const [showDetails, setShowDetails] = useState(false);

  const [pending, setPending] = useState<{ text: string; since: number } | null>(null);
  const [awaiting, setAwaiting] = useState<'confirmation' | 'answer' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [testPhone, setTestPhone] = useState('');
  const [progress, setProgress] = useState<TurnProgress[]>([]);
  const abort = useRef<AbortController | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => { bottom.current?.scrollIntoView({ block: 'end' }); }, [messages.length, pending]);

  async function send(text: string) {
    setError(null);
    setPending({ text, since: stamp() });
    setProgress([]);
    abort.current = new AbortController();
    try {
      const r = await chatView.turnLive({ message: text, session_id: sessionId, contact_number: testPhone.trim() || null },
        (p) => setProgress((all) => [...all, p]), abort.current.signal);
      const sid = r.session_id;
      const added = [r.inbound, r.outbound].filter((m): m is ChatMessage => Boolean(m));
      qc.setQueryData<ChatMessage[]>(['chat-view', tenant, sid], (old) => [...(sid === sessionId ? old ?? messages : []), ...added]);
      if (sid && sid !== sessionId) setSessionId(sid);
      setAwaiting(r.awaiting);
      void qc.invalidateQueries({ queryKey: ['chat-details', tenant, sid] });
    } catch (e) {
      if ((e as Error).name === 'AbortError') setError('Stopped waiting. The agent may still finish; reload to see its reply.');
      else setError(e instanceof ApiError ? e.message : 'The message did not go through. Try again.');
    } finally {
      setPending(null);
      abort.current = null;
    }
  }

  /** Ask again for the latest reply. The old pair is replaced by the new one. */
  async function regenerate(messageId: string) {
    const out = messages.find((m) => m.id === messageId);
    const idx = messages.findIndex((m) => m.id === messageId);
    const userText = idx > 0 && messages[idx - 1].direction === 'in' ? messages[idx - 1].message ?? '' : '';
    if (!out) return;
    setError(null);
    setPending({ text: userText, since: stamp() });
    // Hide the pair being replaced while the agent works on it again.
    const before = messages;
    qc.setQueryData<ChatMessage[]>(key, (old) => (old ?? []).filter((m, i) => m.id !== messageId && !(i === idx - 1 && m.direction === 'in')));
    abort.current = new AbortController();
    try {
      const r = await chatView.regenerate(messageId, abort.current.signal);
      const added = [r.inbound, r.outbound].filter((m): m is ChatMessage => Boolean(m));
      qc.setQueryData<ChatMessage[]>(key, (old) => [...(old ?? []).filter((m) => !r.replaced.includes(m.id)), ...added]);
      setAwaiting(r.awaiting);
      void qc.invalidateQueries({ queryKey: detailsKey });
    } catch (e) {
      qc.setQueryData<ChatMessage[]>(key, before);
      if ((e as Error).name === 'AbortError') setError('Stopped waiting. Reload to see the new reply.');
      else setError(e instanceof ApiError ? e.message : 'Could not regenerate the reply. Try again.');
    } finally {
      setPending(null);
      abort.current = null;
    }
  }
  const latestReplyId = [...messages].reverse().find((m) => m.direction === 'out')?.id ?? null;

  const rate = useMutation({
    mutationFn: ({ id, rating }: { id: string; rating: 'up' | 'down' }) => chatView.rate(id, rating),
    onSuccess: (r, { id }) => {
      qc.setQueryData<ChatMessage[]>(key, (old) => old?.map((m) => (m.id === id ? { ...m, rating: r.rating } : m)));
    },
    onError: () => setError('Your rating was not saved. Try again.'),
  });

  function newConversation() {
    setSessionId(null);
    setAwaiting(null);
    setError(null);
  }

  const staff = session?.user.auth === 'pos';

  return (
    <div className="h-full flex flex-col">
      <div className="flex flex-wrap items-center gap-2 px-4 py-2.5 border-b border-border/80">
        <div className="text-xs text-muted">
          Chatting with <span className="text-foreground font-medium">{currentStore?.name ?? 'this store'}</span>&apos;s agent
        </div>
        {staff && (
          <div className="flex items-center gap-2 ml-auto">
            <label htmlFor="test-phone" className="text-[11px] text-muted-2">Test as customer phone</label>
            <Input id="test-phone" className="h-8 w-40" inputMode="tel" placeholder="0917 555 0548" value={testPhone}
              onChange={(e) => setTestPhone(e.target.value)} disabled={Boolean(sessionId)} title={sessionId ? 'Start a new conversation to change the phone' : undefined} />
          </div>
        )}
        <Button size="sm" variant="secondary" onClick={newConversation} className={cn(!staff && 'ml-auto')} disabled={Boolean(pending)}>
          <MessageSquarePlus size={14} /> New conversation
        </Button>
        <Button size="sm" variant="ghost" aria-expanded={showDetails} onClick={() => setShowDetails((open) => !open)}>Session details</Button>
      </div>
      {showDetails && <aside className="max-h-72 overflow-auto border-b border-border bg-surface/40 px-4 py-3 text-sm space-y-2" aria-label="Session details">
        {!sessionId ? <p className="text-xs text-muted">Start a conversation to see its details.</p>
          : details.isLoading ? <Loading rows={2} />
          : details.isError ? <LoadError what="the session details" error={details.error} onRetry={() => details.refetch()} className="p-0" />
          : details.data && <>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
              <dt className="text-muted">Session</dt><dd className="font-mono break-all">{details.data.session.id}</dd>
              <dt className="text-muted">Intent</dt><dd>{details.data.session.current_intent ?? '—'}{details.data.session.current_scope ? ` · ${details.data.session.current_scope}` : ''}</dd>
              <dt className="text-muted">Waiting for</dt><dd>{details.data.session.awaiting ?? 'Nothing'}</dd>
            </dl>
            <details open><summary className="micro cursor-pointer">Conversation context</summary><pre className="mt-1 whitespace-pre-wrap font-mono text-[11px] text-muted">{JSON.stringify({ slots: details.data.session.slots, context: details.data.session.context }, null, 2)}</pre></details>
            <details><summary className="micro cursor-pointer">Customer</summary><pre className="mt-1 whitespace-pre-wrap font-mono text-[11px] text-muted">{JSON.stringify(details.data.session.customer ?? { id: details.data.session.customer_id, phone: details.data.session.contact_number }, null, 2)}</pre></details>
          </>}
      </aside>}

      <div className="flex-1 min-h-0 overflow-y-auto scroll-region">
        <div className="mx-auto max-w-3xl px-4 py-5 flex flex-col gap-4" aria-live="polite">
          {history.isLoading ? (
            <Loading rows={2} />
          ) : history.isError ? (
            <LoadError what="this conversation" error={history.error} onRetry={() => history.refetch()} className="self-center" />
          ) : messages.length === 0 && !pending ? (
            <Empty title="Say hello to the agent" description="Ask about prices, your balance, or place an order. Rate each reply, or regenerate the latest one." />
          ) : null}

          {messages.map((m) => (
            <Bubble key={m.id} direction={m.direction} text={m.message ?? ''} at={m.created_at}>
              {m.direction === 'out' && (
                <RateButtons value={m.rating} busy={rate.isPending && rate.variables?.id === m.id}
                  onRate={(rating) => rate.mutate({ id: m.id, rating })}
                  onRegenerate={m.id === latestReplyId && !pending ? () => void regenerate(m.id) : undefined} />
              )}
              {m.id === latestReplyId && !pending && (
                <FollowUpCard awaiting={m.follow_up ? m.follow_up.awaiting : awaiting ?? details.data?.session.awaiting}
                  slots={m.follow_up?.requested_slots ?? []} onSend={send} />
              )}
            </Bubble>
          ))}
          {pending && <Bubble direction="in" text={pending.text} />}
          {pending && <LiveStatus since={pending.since} events={progress} onStop={() => abort.current?.abort()} />}
          {error && <p role="alert" className="self-center text-xs text-danger">{error}</p>}
          <div ref={bottom} />
        </div>
      </div>

      <div className="mx-auto w-full max-w-3xl">
        <Composer onSend={send} disabled={Boolean(pending)} />
      </div>
    </div>
  );
}

function FollowUpCard({ awaiting, slots, onSend }: {
  awaiting?: string | null; slots: string[]; onSend: (text: string) => Promise<void>;
}) {
  if (awaiting === 'confirmation') return <section className="mt-2 rounded border border-border p-3" aria-label="Confirm action">
    <p className="mb-2 text-xs font-medium">Confirm action</p>
    <div className="flex flex-wrap gap-2">{CONFIRM_REPLIES.map(({ label, text }) => (
      <Button key={text} size="sm" type="button" onClick={() => void onSend(text)}>{label}</Button>
    ))}</div>
  </section>;
  if (awaiting !== 'slot' && awaiting !== 'answer') return null;
  const fields = slots.length ? slots : ['answer'];
  return <form className="mt-2 space-y-2 rounded border border-border p-3" aria-label="Follow-up details" onSubmit={(event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const values = fields.map((name) => String(data.get(name) ?? '').trim());
    if (values.some((value) => !value)) return;
    const reply = slots.length ? slots.map((name, index) => `${name}: ${values[index]}`).join('\n') : values[0];
    if (reply.length <= 2000) void onSend(reply);
  }}>
    {fields.map((name) => <label key={name} className="block text-xs">{name.replaceAll('_', ' ')}
      <Input name={name} required maxLength={250} />
    </label>)}
    <Button size="sm" type="submit">Send details</Button>
  </form>;
}

function RateButtons({ value, onRate, busy, onRegenerate }: {
  value: 'up' | 'down' | null; onRate: (r: 'up' | 'down') => void; busy: boolean;
  /** Only on the latest reply. */
  onRegenerate?: () => void;
}) {
  const btn = (r: 'up' | 'down', Icon: typeof ThumbsUp, label: string) => (
    <button
      type="button"
      aria-label={label}
      aria-pressed={value === r}
      disabled={busy}
      onClick={() => onRate(r)}
      className={cn(
        'h-7 w-7 grid place-items-center rounded-md border transition-colors disabled:opacity-50',
        value === r
          ? r === 'up' ? 'bg-success/15 border-success/30 text-success' : 'bg-danger/15 border-danger/30 text-danger'
          : 'border-transparent text-muted-2 hover:text-foreground hover:bg-surface-2',
      )}
    >
      <Icon size={13} />
    </button>
  );
  return (
    <div className="flex items-center gap-1 px-1">
      {btn('up', ThumbsUp, 'Good reply')}
      {btn('down', ThumbsDown, 'Bad reply')}
      {onRegenerate && (
        <button type="button" onClick={onRegenerate} aria-label="Regenerate reply" title="Ask the agent again"
          className="h-7 px-2 inline-flex items-center gap-1 rounded-md text-[11px] text-muted-2 hover:text-foreground hover:bg-surface-2">
          <RefreshCw size={12} /> Regenerate
        </button>
      )}
      {value && <span className="text-[11px] text-muted-2 ml-1">{value === 'up' ? 'Thanks!' : 'Thanks, we will look at this one.'}</span>}
    </div>
  );
}
