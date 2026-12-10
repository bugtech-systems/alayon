'use client';
// Review › Inbox (docs/studio-v2-design.md §7): everything waiting for review in one list,
// filtered by source (Training, Unplaced, Held, Picks, Ratings) and status (open, done, approved,
// rejected). The right pane works the selected item. Mark done takes an item off the open list
// without approving or rejecting it (Reopen brings it back). On phones the list and the item
// take turns on screen.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Check, CheckCheck, Inbox as InboxIcon, RotateCcw, Sparkles } from 'lucide-react';
import { api } from '@/lib/api/client';
import { review, type InboxItem, type InboxSource, type InboxStatus } from '@/lib/api/review';
import { suggestions } from '@/lib/api/turns';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Empty } from '@/components/ui/Empty';
import { Select } from '@/components/ui/Select';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';
import { ProposalPane } from './ProposalPane';
import { HeldPane, PickPane, RatingPane } from './ReplyPanes';
import { cn } from '@/lib/cn';
import { dateTime } from '@/lib/format';

export const SOURCE_LABEL: Record<InboxSource, string> = {
  training: 'Training', unplaced: 'Unplaced', held: 'Held replies', pick: 'Picks', rating: 'Ratings',
};
const SOURCE_HELP: Record<InboxSource, string> = {
  training: 'Proposals a Training turn or Propose drafted: an intent, its procedure and answer template.',
  unplaced: 'Messages the agent could not place, grouped when similar.',
  held: 'Guided Train Mode replies waiting to be sent.',
  pick: 'Trainer picks: an intent for a message, a preferred or corrected reply.',
  rating: 'Thumbs and corrections from Chat and the Playground.',
};
const STATUS_TONE: Record<InboxStatus, 'yellow' | 'green' | 'slate' | 'blue'> = { open: 'yellow', done: 'blue', approved: 'green', rejected: 'slate' };

export function InboxTab({ initialSource, canWork, canApprove, canSaveMemory, focus }: {
  initialSource: InboxSource | ''; canWork: boolean; canApprove: boolean; canSaveMemory: boolean; focus?: string | null;
}) {
  const qc = useQueryClient();
  const [source, setSource] = useState<InboxSource | ''>(initialSource);
  const [status, setStatus] = useState<InboxStatus | 'all'>('open');
  const [selected, setSelected] = useState<string | null>(focus ?? null);
  const [notice, setNotice] = useState<string | null>(null);
  const list = useQuery({ queryKey: ['review-inbox', source, status], queryFn: ({ signal }) => review.inbox(source, status, signal) });
  const group = useMutation({
    mutationFn: () => api('/learning/proposals/cluster', { method: 'POST', body: {} }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['review-inbox'] }),
  });
  const items = list.data?.items ?? [];
  const openPicks = source === 'pick' && status === 'open' ? items.filter((i) => i.status === 'open' && !i.excluded) : [];
  const approveAll = useMutation({
    mutationFn: () => suggestions.bulk(openPicks.map((i) => i.ref.id), 'approve'),
    onSuccess: (r) => {
      const ok = r.results.filter((x) => x.ok).length;
      setNotice(`Approved ${ok} of ${r.results.length} picks.`);
      void qc.invalidateQueries({ queryKey: ['review-inbox'] });
    },
  });
  const markDone = useMutation({
    mutationFn: ({ ids, done: d }: { ids: string[]; done: boolean }) => review.markDone(ids, d).then((r) => ({ ...r, ids, done: d })),
    onSuccess: (r) => {
      setNotice(r.done ? `Marked ${r.ids.length === 1 ? 'the item' : `${r.ids.length} items`} done.` : 'Opened again.');
      if (r.ids.includes(selected ?? '')) setSelected(null);
      void qc.invalidateQueries({ queryKey: ['review-inbox'] });
    },
  });
  const item = items.find((i) => i.id === selected) ?? null;
  const openShown = items.filter((i) => i.status === 'open');
  const counts = list.data?.counts;
  const done = (text: string) => {
    setNotice(text); setSelected(null);
    void qc.invalidateQueries({ queryKey: ['review-inbox'] });
    void qc.invalidateQueries({ queryKey: ['proposals'] });
    void qc.invalidateQueries({ queryKey: ['learning-summary'] });
  };

  return (
    <div className="grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] lg:divide-x divide-border min-h-[460px]">
      <div className={cn('min-w-0', item && 'hidden lg:block')}>
        <div className="p-3 border-b border-border space-y-2">
          <div role="radiogroup" aria-label="Source" className="flex gap-1 overflow-x-auto -mx-1 px-1 pb-0.5 scroll-region">
            {(['', 'training', 'unplaced', 'held', 'pick', 'rating'] as const).map((s) => {
              const n = s ? counts?.source[s] : counts ? Object.values(counts.source).reduce((a, b) => a + b, 0) : undefined;
              return (
                <button key={s || 'all'} type="button" role="radio" aria-checked={source === s} title={s ? SOURCE_HELP[s] : 'Every source'}
                  onClick={() => { setSource(s); setSelected(null); }}
                  className={cn('shrink-0 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors',
                    source === s ? 'bg-brand-500/20 text-foreground ring-1 ring-brand-400/60' : 'text-muted hover:text-foreground hover:bg-surface-3')}>
                  {s ? SOURCE_LABEL[s] : 'All'}{n ? <span className="ml-1 tnum text-muted">{n}</span> : null}
                </button>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="inbox-status" className="text-xs text-muted">Show</label>
            <Select id="inbox-status" className="w-auto h-8 text-xs" value={status} onChange={(e) => { setStatus(e.target.value as InboxStatus | 'all'); setSelected(null); }}>
              <option value="open">Open</option>
              <option value="done">Done</option>
              <option value="approved">Approved or sent</option>
              <option value="rejected">Rejected</option>
              <option value="all">All</option>
            </Select>
            {canWork && openShown.length > 1 && (
              <Button size="sm" variant="ghost" className="ml-auto" disabled={markDone.isPending}
                onClick={() => markDone.mutate({ ids: openShown.map((i) => i.id), done: true })}
                title="Take every item shown here off the open list. Nothing is approved or rejected; you can reopen them under Done.">
                <CheckCheck size={14} /> Mark all done
              </Button>
            )}
            {canApprove && openPicks.length > 1 && (
              <Button size="sm" variant="secondary" onClick={() => approveAll.mutate()} disabled={approveAll.isPending}>
                {approveAll.isPending ? 'Approving…' : `Approve all ${openPicks.length}`}
              </Button>
            )}
            {(source === '' || source === 'unplaced') && (
              <Button size="sm" variant="ghost" onClick={() => group.mutate()} disabled={!canWork || group.isPending}
                title="Group similar unplaced messages into one proposal">
                {group.isPending ? 'Grouping…' : 'Group similar'}
              </Button>
            )}
          </div>
        </div>
        <FormStatus className="px-3 py-2" error={group.error ?? approveAll.error ?? markDone.error} />
        {notice && <p role="status" className="px-3 py-2 text-xs text-success border-b border-border">{notice}</p>}
        {list.isLoading ? <Loading className="p-3" />
          : list.isError ? <LoadError what="the inbox" error={list.error} onRetry={() => list.refetch()} className="p-3" />
          : items.length === 0 ? (
            <Empty icon={<InboxIcon size={18} />} title={status === 'open' ? 'Nothing to review' : 'Nothing here'}
              description={source ? SOURCE_HELP[source] : 'Proposals, held replies, picks and ratings show up here. Train Mode (Playground › Agent › Live agent) decides when messages are recorded.'} />
          ) : (
            <ul className="divide-y divide-border">
              {items.map((r) => (
                <Row key={r.id} item={r} selected={r.id === selected} onSelect={() => { setSelected(r.id); setNotice(null); }}
                  canWork={canWork} busy={markDone.isPending} onDone={(d) => markDone.mutate({ ids: [r.id], done: d })} />
              ))}
            </ul>
          )}
      </div>
      <div className={cn('min-w-0 p-4', !item && 'hidden lg:block')}>
        {item && (
          <div className="flex items-center gap-2 mb-3 -mt-1">
            <Button size="sm" variant="ghost" className="lg:hidden -ml-2" onClick={() => setSelected(null)}><ArrowLeft size={14} /> Inbox</Button>
            {canWork && (item.status === 'open' || item.status === 'done') && (
              <Button size="sm" variant="secondary" className="ml-auto" disabled={markDone.isPending}
                onClick={() => markDone.mutate({ ids: [item.id], done: item.status === 'open' })}>
                {item.status === 'open' ? <><Check size={14} /> Mark done</> : <><RotateCcw size={14} /> Reopen</>}
              </Button>
            )}
          </div>
        )}
        {!item ? <p className="text-sm text-muted">Pick an item to review it.</p>
          : item.kind === 'proposal' ? <ProposalPane key={item.id} id={item.ref.id} canDraft={canWork} canApprove={canApprove} onDone={done} />
          : item.kind === 'held' ? <HeldPane key={item.id} item={item} canSend={canWork} />
          : item.kind === 'suggestion' ? <PickPane key={item.id} item={item} canApprove={canApprove} />
          : <RatingPane key={item.id} item={item} canSave={canSaveMemory} />}
      </div>
    </div>
  );
}

function Row({ item, selected, onSelect, canWork, busy, onDone }: {
  item: InboxItem; selected: boolean; onSelect: () => void; canWork: boolean; busy: boolean; onDone: (done: boolean) => void;
}) {
  const toggleable = canWork && (item.status === 'open' || item.status === 'done');
  return (
    <li className={cn('flex items-stretch', selected && 'bg-surface-2')}>
      <button type="button" aria-pressed={selected} onClick={onSelect}
        className="min-w-0 flex-1 text-left px-3 py-2.5 hover:bg-surface-2/60">
        <span className="flex items-center gap-1.5 text-[11px] text-muted">
          <Badge tone="slate">{SOURCE_LABEL[item.source]}</Badge>
          <span className="truncate">{item.title}</span>
          <span className="ml-auto shrink-0">{dateTime(item.created_at)}</span>
        </span>
        <span className="block text-sm break-words mt-1">{item.text || item.reply || '—'}</span>
        <span className="flex flex-wrap items-center gap-1.5 mt-1 text-[11px] text-muted">
          {item.status !== 'open' && <Badge tone={STATUS_TONE[item.status]}>{item.status}</Badge>}
          {item.raw_status === 'eval_failed' && <Badge tone="red">failed the eval gate</Badge>}
          {item.count > 1 && <span>{item.count} messages</span>}
          {item.drafted && <Badge tone="purple"><Sparkles size={10} /> drafted</Badge>}
          {item.excluded && <Badge tone="slate">removed from learning</Badge>}
        </span>
      </button>
      {toggleable && (
        <button type="button" disabled={busy} onClick={() => onDone(item.status === 'open')}
          className="shrink-0 w-11 grid place-items-center text-muted hover:text-success hover:bg-surface-2/60 disabled:opacity-50"
          aria-label={item.status === 'open' ? `Mark “${(item.text || item.title).slice(0, 40)}” done` : 'Reopen'}
          title={item.status === 'open' ? 'Mark done: take it off the open list' : 'Reopen'}>
          {item.status === 'open' ? <Check size={16} /> : <RotateCcw size={15} />}
        </button>
      )}
    </li>
  );
}
