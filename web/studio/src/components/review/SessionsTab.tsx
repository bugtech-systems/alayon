'use client';
// Review › Sessions (docs/studio-v2-design.md §7.1, §7.2): open a conversation, keep or remove
// each turn from learning (wrong data, test noise, personal details), and Propose from the
// turns you pick. Removing a turn switches off memory learned only from it and closes its open
// proposals and picks; putting it back switches that memory on again.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, MessagesSquare, Sparkles } from 'lucide-react';
import { review, type ExcludeResult, type Turn } from '@/lib/api/review';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Empty } from '@/components/ui/Empty';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';
import { cn } from '@/lib/cn';
import { dateTime } from '@/lib/format';

const summary = (r: ExcludeResult, excluded: boolean) => excluded
  ? `Removed ${r.messages} message${r.messages === 1 ? '' : 's'} from learning: ${r.memory} memory row${r.memory === 1 ? '' : 's'} switched off, ${r.proposals} proposal${r.proposals === 1 ? '' : 's'} and ${r.picks} pick${r.picks === 1 ? '' : 's'} closed.`
  : `Put ${r.messages} message${r.messages === 1 ? '' : 's'} back: ${r.memory} memory row${r.memory === 1 ? '' : 's'} switched on again.`;

export function SessionsTab({ canWork, initialSession, onProposed }: { canWork: boolean; initialSession?: string; onProposed: (proposalId: string) => void }) {
  const [selected, setSelected] = useState(initialSession || '');
  const sessions = useQuery({ queryKey: ['review-sessions'], queryFn: ({ signal }) => review.sessions(signal) });
  const rows = sessions.data?.rows ?? [];
  return (
    <div className="grid lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.4fr)] lg:divide-x divide-border min-h-[460px]">
      <div className={cn('min-w-0', selected && 'hidden lg:block')}>
        <p className="p-3 border-b border-border text-xs text-muted">Recent conversations from Chat, the Playground and simulations.</p>
        {sessions.isLoading ? <Loading className="p-3" />
          : sessions.isError ? <LoadError what="the conversations" error={sessions.error} onRetry={() => sessions.refetch()} className="p-3" />
          : !rows.length ? <Empty icon={<MessagesSquare size={18} />} title="No conversations yet" description="Talk to the agent in Chat or the Playground first." />
          : (
            <ul className="divide-y divide-border">
              {rows.map((s) => (
                <li key={s.id}>
                  <button type="button" aria-pressed={s.id === selected} onClick={() => setSelected(s.id)}
                    className={cn('w-full text-left px-3 py-2.5 hover:bg-surface-2/60', s.id === selected && 'bg-surface-2')}>
                    <span className="block text-sm truncate">{s.first_message || s.id}</span>
                    <span className="flex flex-wrap items-center gap-1.5 mt-1 text-[11px] text-muted">
                      {s.channel && <Badge tone="slate">{s.channel}</Badge>}
                      <span>{s.turns} turn{s.turns === 1 ? '' : 's'}</span>
                      {s.excluded > 0 && <Badge tone="yellow">{s.excluded} removed from learning</Badge>}
                      <span className="ml-auto">{dateTime(s.last_at)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
      </div>
      <div className={cn('min-w-0 p-4', !selected && 'hidden lg:block')}>
        {selected && <Button size="sm" variant="ghost" className="lg:hidden -ml-2 mb-2" onClick={() => setSelected('')}><ArrowLeft size={14} /> Conversations</Button>}
        {!selected ? <p className="text-sm text-muted">Pick a conversation to review its turns.</p>
          : <Conversation key={selected} id={selected} canWork={canWork} onProposed={onProposed} />}
      </div>
    </div>
  );
}

function Conversation({ id, canWork, onProposed }: { id: string; canWork: boolean; onProposed: (proposalId: string) => void }) {
  const qc = useQueryClient();
  const turns = useQuery({ queryKey: ['review-turns', id], queryFn: ({ signal }) => review.turns(id, signal) });
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['review-turns', id] });
    void qc.invalidateQueries({ queryKey: ['review-sessions'] });
    void qc.invalidateQueries({ queryKey: ['review-inbox'] });
  };
  const toggle = useMutation({
    mutationFn: ({ messageId, excluded }: { messageId: string; excluded: boolean }) => review.excludeTurn(messageId, excluded).then((r) => ({ r, excluded })),
    onSuccess: ({ r, excluded }) => { setNotice(summary(r, excluded)); refresh(); },
  });
  const all = useMutation({
    mutationFn: (excluded: boolean) => review.excludeSession(id, excluded).then((r) => ({ r, excluded })),
    onSuccess: ({ r, excluded }) => { setNotice(summary(r, excluded)); refresh(); },
  });
  const propose = useMutation({
    mutationFn: () => review.propose([...picked]),
    onSuccess: (r) => { setPicked(new Set()); refresh(); onProposed(r.id); },
  });
  if (turns.isLoading) return <Loading rows={4} />;
  if (turns.isError || !turns.data) return <LoadError what="the conversation" error={turns.error} onRetry={() => turns.refetch()} className="p-0" />;
  const list: Turn[] = turns.data.turns;
  const customer = list.filter((t) => t.direction === 'in');
  const anyIncluded = customer.some((t) => !t.excluded);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-muted truncate">{id}</span>
        {canWork && (
          <div className="ml-auto flex gap-2">
            <Button size="sm" disabled={!picked.size || propose.isPending} onClick={() => propose.mutate()}
              title="The model drafts what to learn from the picked turns: a new intent or a change to one">
              <Sparkles size={13} /> {propose.isPending ? 'Proposing… (up to a minute)' : `Propose from ${picked.size || 'picked'} turn${picked.size === 1 ? '' : 's'}`}
            </Button>
            <Button size="sm" variant="ghost" disabled={all.isPending} onClick={() => all.mutate(anyIncluded)}>
              {anyIncluded ? 'Remove conversation from learning' : 'Put conversation back'}
            </Button>
          </div>
        )}
      </div>
      {notice && <p role="status" className="text-xs text-success">{notice}</p>}
      <FormStatus error={toggle.error ?? all.error ?? propose.error} />
      <ol className="space-y-2">
        {list.map((t) => {
          const isCustomer = t.direction === 'in';
          return (
            <li key={t.id} className={cn('rounded-lg border p-2.5 text-sm', isCustomer ? 'border-border' : 'border-border/60 bg-surface-2/40 ml-6', t.excluded && 'opacity-60')}>
              <div className="flex items-start gap-2">
                {isCustomer && canWork && (
                  <input type="checkbox" className="mt-1 accent-[var(--color-brand-400)]" checked={picked.has(t.id)} disabled={t.excluded}
                    aria-label={`Use “${t.message.slice(0, 40)}” as evidence`}
                    onChange={() => setPicked((s) => { const n = new Set(s); if (n.has(t.id)) n.delete(t.id); else n.add(t.id); return n; })} />
                )}
                <div className="min-w-0 flex-1">
                  <p className="text-[11px] text-muted flex flex-wrap items-center gap-1.5">
                    <span>{isCustomer ? 'Customer' : 'Agent'}</span>
                    {!isCustomer && t.intent && <Badge className="font-mono">{t.intent}</Badge>}
                    {t.excluded && <Badge tone="yellow">removed from learning{t.reason ? `: ${t.reason}` : ''}</Badge>}
                    <span className="ml-auto">{dateTime(t.created_at)}</span>
                  </p>
                  <p className="break-words">{t.message}</p>
                </div>
                {isCustomer && canWork && (
                  <Button size="sm" variant="ghost" className="shrink-0" disabled={toggle.isPending}
                    onClick={() => toggle.mutate({ messageId: t.id, excluded: !t.excluded })}>
                    {t.excluded ? 'Include' : 'Remove'}
                  </Button>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      <p className="text-[11px] text-muted-2">Remove takes the customer message and the agent&apos;s reply out of learning together.</p>
    </div>
  );
}
