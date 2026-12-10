'use client';
// Review › Inbox (docs/studio-v2-design.md §7): everything waiting for review in one list,
// filtered by source (Training, Unplaced, Held, Picks, Ratings) and status (open, approved,
// rejected). The right pane works the selected item.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Inbox as InboxIcon, Sparkles } from 'lucide-react';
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
const STATUS_TONE: Record<InboxStatus, 'yellow' | 'green' | 'slate'> = { open: 'yellow', approved: 'green', rejected: 'slate' };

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
  const item = items.find((i) => i.id === selected) ?? null;
  const counts = list.data?.counts;
  const done = (text: string) => {
    setNotice(text); setSelected(null);
    void qc.invalidateQueries({ queryKey: ['review-inbox'] });
    void qc.invalidateQueries({ queryKey: ['proposals'] });
    void qc.invalidateQueries({ queryKey: ['learning-summary'] });
  };

  return (
    <div className="grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] divide-y lg:divide-y-0 lg:divide-x divide-border min-h-[460px]">
      <div className="min-w-0">
        <div className="p-3 border-b border-border space-y-2">
          <div role="radiogroup" aria-label="Source" className="flex flex-wrap gap-1">
            {(['', 'training', 'unplaced', 'held', 'pick', 'rating'] as const).map((s) => {
              const n = s ? counts?.source[s] : counts ? Object.values(counts.source).reduce((a, b) => a + b, 0) : undefined;
              return (
                <button key={s || 'all'} type="button" role="radio" aria-checked={source === s} title={s ? SOURCE_HELP[s] : 'Every source'}
                  onClick={() => { setSource(s); setSelected(null); }}
                  className={cn('rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                    source === s ? 'bg-brand-500/20 text-foreground ring-1 ring-brand-400/60' : 'text-muted hover:text-foreground hover:bg-surface-3')}>
                  {s ? SOURCE_LABEL[s] : 'All'}{n ? <span className="ml-1 tnum text-muted">{n}</span> : null}
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-2">
            <label htmlFor="inbox-status" className="text-xs text-muted">Show</label>
            <Select id="inbox-status" className="w-auto h-8 text-xs" value={status} onChange={(e) => { setStatus(e.target.value as InboxStatus | 'all'); setSelected(null); }}>
              <option value="open">Open</option>
              <option value="approved">Approved or sent</option>
              <option value="rejected">Rejected</option>
              <option value="all">All</option>
            </Select>
            {canApprove && openPicks.length > 1 && (
              <Button size="sm" variant="secondary" className="ml-auto" onClick={() => approveAll.mutate()} disabled={approveAll.isPending}>
                {approveAll.isPending ? 'Approving…' : `Approve all ${openPicks.length}`}
              </Button>
            )}
            {(source === '' || source === 'unplaced') && (
              <Button size="sm" variant="ghost" className="ml-auto" onClick={() => group.mutate()} disabled={!canWork || group.isPending}
                title="Group similar unplaced messages into one proposal">
                {group.isPending ? 'Grouping…' : 'Group similar'}
              </Button>
            )}
          </div>
        </div>
        <FormStatus className="px-3 py-2" error={group.error ?? approveAll.error} />
        {notice && <p role="status" className="px-3 py-2 text-xs text-success border-b border-border">{notice}</p>}
        {list.isLoading ? <Loading className="p-3" />
          : list.isError ? <LoadError what="the inbox" error={list.error} onRetry={() => list.refetch()} className="p-3" />
          : items.length === 0 ? (
            <Empty icon={<InboxIcon size={18} />} title={status === 'open' ? 'Nothing to review' : 'Nothing here'}
              description={source ? SOURCE_HELP[source] : 'Proposals, held replies, picks and ratings show up here. Train Mode (Settings) decides when messages are recorded.'} />
          ) : (
            <ul className="divide-y divide-border">
              {items.map((r) => <Row key={r.id} item={r} selected={r.id === selected} onSelect={() => { setSelected(r.id); setNotice(null); }} />)}
            </ul>
          )}
      </div>
      <div className="min-w-0 p-4">
        {!item ? <p className="text-sm text-muted">Pick an item to review it.</p>
          : item.kind === 'proposal' ? <ProposalPane key={item.id} id={item.ref.id} canDraft={canWork} canApprove={canApprove} onDone={done} />
          : item.kind === 'held' ? <HeldPane key={item.id} item={item} canSend={canWork} />
          : item.kind === 'suggestion' ? <PickPane key={item.id} item={item} canApprove={canApprove} />
          : <RatingPane key={item.id} item={item} canSave={canSaveMemory} />}
      </div>
    </div>
  );
}

function Row({ item, selected, onSelect }: { item: InboxItem; selected: boolean; onSelect: () => void }) {
  return (
    <li>
      <button type="button" aria-pressed={selected} onClick={onSelect}
        className={cn('w-full text-left px-3 py-2.5 hover:bg-surface-2/60', selected && 'bg-surface-2')}>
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
    </li>
  );
}
