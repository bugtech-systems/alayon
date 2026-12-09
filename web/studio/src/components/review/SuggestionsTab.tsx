'use client';
// Review → Suggestions: the trainer's picks from the Playground and annotations,
// waiting for an owner or manager. Nothing changes the agent until a pick is approved;
// approving shows exactly what changed in memory.
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Check, GitFork, PencilLine, Shuffle, X } from 'lucide-react';
import { suggestions, type Suggestion, type SuggestionKind, type SuggestionLearned } from '@/lib/api/turns';
import { ApiError } from '@/lib/api/client';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Empty } from '@/components/ui/Empty';
import { Select } from '@/components/ui/Select';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';
import { dateTime } from '@/lib/format';

const KIND: Record<SuggestionKind, { label: string; icon: typeof GitFork; effect: string }> = {
  intent_example: { label: 'Intent picks', icon: GitFork, effect: 'Adds the message as a phrasing for the picked intent; the phrasings that sent it elsewhere lose a little quality.' },
  preferred_reply: { label: 'Preferred replies', icon: Shuffle, effect: 'Adds the picked reply as an example; the original reply is rated up if it was the pick, down if not.' },
  reply_correction: { label: 'Corrected replies', icon: PencilLine, effect: 'Adds the corrected reply as an example, rates the original down and lowers the quality of the facts it used.' },
};
const ORDER: SuggestionKind[] = ['intent_example', 'preferred_reply', 'reply_correction'];

export function SuggestionsTab({ canApprove }: { canApprove: boolean }) {
  const [status, setStatus] = useState<'pending' | 'approved' | 'rejected' | 'all'>('pending');
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [learned, setLearned] = useState<Record<string, SuggestionLearned>>({});
  // Rows reviewed in this view stay in place with their result until the filter changes,
  // so "What the agent learned" is visible after Approve.
  const [done, setDone] = useState<Record<string, Suggestion>>({});
  const client = useQueryClient();
  const list = useQuery({ queryKey: ['suggestions', status], queryFn: () => suggestions.list(status) });
  const groups = useMemo(() => {
    const rows = list.data?.rows ?? [];
    const seen = new Set(rows.map((r) => r.id));
    const all = [...rows.map((r) => done[r.id] ?? r), ...Object.values(done).filter((r) => !seen.has(r.id))]
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return ORDER.map((k) => ({ kind: k, rows: all.filter((r) => r.kind === k) })).filter((g) => g.rows.length);
  }, [list.data, done]);
  const markDone = (rows: Suggestion[], to: 'approved' | 'rejected') => setDone((o) => ({ ...o, ...Object.fromEntries(rows.map((r) => [r.id, { ...r, status: to }])) }));
  const refresh = () => { void client.invalidateQueries({ queryKey: ['suggestions'] }); void client.invalidateQueries({ queryKey: ['memory-usage'] }); };

  const bulk = useMutation({
    mutationFn: (action: 'approve' | 'reject') => suggestions.bulk([...chosen], action),
    onSuccess: (r, action) => {
      const next = { ...learned };
      for (const x of r.results) if (x.learned) next[x.id] = x.learned;
      setLearned(next);
      markDone((list.data?.rows ?? []).filter((x) => chosen.has(x.id)), action === 'approve' ? 'approved' : 'rejected');
      setChosen(new Set());
      refresh();
    },
  });
  const toggle = (id: string) => setChosen((old) => { const s = new Set(old); if (s.has(id)) s.delete(id); else s.add(id); return s; });

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 p-3 border-b border-border">
        <label htmlFor="sg-status" className="text-xs text-muted">Show</label>
        <Select id="sg-status" className="h-8 w-40 text-xs" value={status} onChange={(e) => { setStatus(e.target.value as typeof status); setChosen(new Set()); setDone({}); }}>
          <option value="pending">Waiting for review</option>
          <option value="approved">Approved</option>
          <option value="rejected">Rejected</option>
          <option value="all">All</option>
        </Select>
        {canApprove && status === 'pending' && chosen.size > 0 && (
          <div className="flex items-center gap-2 ml-auto">
            <span className="text-xs text-muted">{chosen.size} selected</span>
            <Button size="sm" onClick={() => bulk.mutate('approve')} disabled={bulk.isPending}><Check size={13} /> Approve</Button>
            <Button size="sm" variant="secondary" onClick={() => bulk.mutate('reject')} disabled={bulk.isPending}><X size={13} /> Reject</Button>
          </div>
        )}
        <FormStatus error={bulk.error} />
      </div>
      {!canApprove && <p className="px-4 pt-3 text-xs text-muted">Owners and managers approve picks. You can see what is waiting.</p>}
      {list.isLoading ? <Loading className="p-4" />
        : list.isError ? <LoadError what="the suggestions" error={list.error} onRetry={() => list.refetch()} />
        : !groups.length ? <Empty title={status === 'pending' ? 'Nothing waiting' : 'No suggestions'} description="Picks from the Playground (Use this intent, Pick this one) and corrected replies appear here." />
        : groups.map((g) => {
          const K = KIND[g.kind];
          return (
            <section key={g.kind} aria-label={K.label} className="border-b border-border last:border-0">
              <header className="flex items-center gap-2 px-4 pt-4">
                <K.icon size={14} className="text-brand-300" aria-hidden />
                <h3 className="text-sm font-medium">{K.label}</h3>
                <Badge>{g.rows.length}</Badge>
                {canApprove && status === 'pending' && (
                  <button type="button" className="ml-auto text-[11px] text-muted hover:text-foreground"
                    onClick={() => setChosen((old) => { const s = new Set(old); const all = g.rows.every((r) => s.has(r.id)); g.rows.forEach((r) => (all ? s.delete(r.id) : s.add(r.id))); return s; })}>
                    Select all
                  </button>
                )}
              </header>
              <p className="px-4 pt-1 text-[11px] text-muted-2">On approval: {K.effect}</p>
              <ul className="divide-y divide-border">
                {g.rows.map((r) => (
                  <Row key={r.id} row={r} canApprove={canApprove} chosen={chosen.has(r.id)} onToggle={() => toggle(r.id)}
                    learned={learned[r.id] ?? r.result} onLearned={(l) => { setLearned((o) => ({ ...o, [r.id]: l })); markDone([r], 'approved'); refresh(); }}
                    onRejected={() => { markDone([r], 'rejected'); refresh(); }} />
                ))}
              </ul>
            </section>
          );
        })}
    </div>
  );
}

function Row({ row, canApprove, chosen, onToggle, learned, onLearned, onRejected }: {
  row: Suggestion; canApprove: boolean; chosen: boolean; onToggle: () => void;
  learned: SuggestionLearned | null; onLearned: (l: SuggestionLearned) => void; onRejected: () => void;
}) {
  const approve = useMutation({ mutationFn: () => suggestions.approve(row.id), onSuccess: (r) => onLearned(r.learned) });
  const reject = useMutation({ mutationFn: () => suggestions.reject(row.id), onSuccess: onRejected });
  const err = approve.error ?? reject.error;
  const pending = row.status === 'pending';
  return (
    <li className="p-4 text-sm flex gap-3">
      {canApprove && pending && (
        <input type="checkbox" className="mt-1 accent-[var(--color-brand-400)]" checked={chosen} onChange={onToggle} aria-label={`Select the suggestion for “${row.utterance}”`} />
      )}
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
          {row.kind === 'intent_example' ? (
            <>
              {row.from_intent && <Badge className="font-mono line-through decoration-danger/70">{row.from_intent}</Badge>}
              <ArrowRight size={12} aria-label="changed to" />
              <Badge tone="brand" className="font-mono">{row.intent}</Badge>
            </>
          ) : row.intent && <Badge className="font-mono">{row.intent}</Badge>}
          {row.status !== 'pending' && <Badge tone={row.status === 'approved' ? 'green' : 'red'}>{row.status}</Badge>}
          {row.created_by && <span>by {row.created_by}</span>}
          {row.reviewer && <span>reviewed by {row.reviewer}</span>}
          <span className="ml-auto">{dateTime(row.created_at)}</span>
        </div>
        <p><span className="text-muted">Customer: </span>{row.utterance}</p>
        {row.kind !== 'intent_example' && row.original_reply && (
          <p className={row.response_text && row.response_text !== row.original_reply ? 'text-muted line-through decoration-danger/50' : 'text-muted'}>
            <span>Agent: </span>{row.original_reply}
          </p>
        )}
        {row.response_text && row.response_text !== row.original_reply && (
          <p><span className="text-success">{row.kind === 'intent_example' ? 'Reply after the re-run: ' : 'Picked reply: '}</span>{row.response_text}</p>
        )}
        {row.note && <p className="text-xs text-muted">Note: {row.note}</p>}
        {canApprove && pending && (
          <div className="flex gap-2 pt-1">
            <Button size="sm" onClick={() => approve.mutate()} disabled={approve.isPending || reject.isPending}><Check size={13} /> Approve</Button>
            <Button size="sm" variant="ghost" onClick={() => reject.mutate()} disabled={approve.isPending || reject.isPending}><X size={13} /> Reject</Button>
          </div>
        )}
        <FormStatus error={err instanceof ApiError ? err.message : err ? 'The review was not saved' : null} />
        {learned && <LearnedDiff l={learned} />}
      </div>
    </li>
  );
}

/** What an approval changed: new memory, quality moves, and the original reply's rating. */
export function LearnedDiff({ l }: { l: SuggestionLearned }) {
  const weights = l.weights.filter((w) => w.changed && w.weight_before != null && w.weight_after != null && w.weight_before !== w.weight_after);
  return (
    <div role="status" className="rounded-lg border border-border bg-surface-2/60 p-2.5 text-[11px] space-y-1">
      <b className="text-xs">What the agent learned</b>
      {l.created.map((c) => (
        <p key={c.id} className="flex gap-1.5"><Badge tone="green">new {c.store}</Badge><span className="truncate" title={c.label}>{c.label}</span></p>
      ))}
      {l.quality.map((q) => (
        <p key={q.id} className="flex gap-1.5">
          <span className="text-muted-2 shrink-0">{q.store ?? 'memory'} quality</span>
          <span className="truncate min-w-0" title={q.label}>{q.label}</span>
          <span className="ml-auto tnum shrink-0">{q.quality_before.toFixed(2)} → <span className={q.quality_after > q.quality_before ? 'text-success' : 'text-danger'}>{q.quality_after.toFixed(2)}</span></span>
        </p>
      ))}
      {weights.map((w) => (
        <p key={w.id} className="flex gap-1.5">
          <span className="text-muted-2 shrink-0">example weight</span>
          <span className="truncate min-w-0" title={w.label}>{w.label}</span>
          <span className="ml-auto tnum shrink-0">{w.weight_before!.toFixed(2)} → <span className={w.weight_after! > w.weight_before! ? 'text-success' : 'text-danger'}>{w.weight_after!.toFixed(2)}</span></span>
        </p>
      ))}
      {l.rated_original && <p className="text-muted">The original reply was rated {l.rated_original === 'up' ? 'good' : 'bad'}.</p>}
    </div>
  );
}
