'use client';
// Full feedback on a Playground reply: rate it, correct the intent or the reply,
// add a note, or keep it as an approved example. Corrections go to the learning loop.
import { useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookmarkPlus, Check, PencilLine, ThumbsDown, ThumbsUp } from 'lucide-react';
import { playground, type LearnedItem } from '@/lib/api/turns';
import { api, ApiError } from '@/lib/api/client';
import { Button } from '@/components/ui/Button';
import { Select } from '@/components/ui/Select';
import { Textarea } from '@/components/ui/Input';
import { cn } from '@/lib/cn';
import { FormStatus } from '@/components/ui/State';

export type Feedback = { kind: 'up' | 'down' | 'correction'; proposal?: boolean; suggestions?: number };

export function FeedbackBar({
  messageId, intent, scope, reply, canPromote, value, onSaved, promotedInitially = false,
}: {
  messageId: string;
  intent: string | null;
  scope: string | null;
  reply: string;
  canPromote: boolean;
  value: Feedback | null;
  onSaved: (f: Feedback) => void;
  /** The reply was already kept as an example (ai_messages.rag_promoted_id). */
  promotedInitially?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [draftIntent, setCorrectIntent] = useState<string | null>(null);
  const [draftReply, setCorrectReply] = useState<string | null>(null);
  const [draftNote, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [promoted, setPromoted] = useState(promotedInitially);
  const [learned, setLearned] = useState<{ items: LearnedItem[]; proposal: boolean } | null>(null);

  const intents = useQuery({ queryKey: ['pg-intents'], queryFn: playground.intents, enabled: open, staleTime: 300_000 });
  const client = useQueryClient();
  const feedbackKey = ['turn-feedback', messageId];
  const annotation = useQuery({
    queryKey: feedbackKey,
    queryFn: ({ signal }) => api<{ feedback: { corrected_intent: string | null; corrected_reply: string | null; note: string | null } | null }>(
      `/messages/${encodeURIComponent(messageId)}/feedback`, { signal }),
    enabled: open,
  });
  const correctIntent = draftIntent ?? annotation.data?.feedback?.corrected_intent ?? '';
  const correctReply = draftReply ?? annotation.data?.feedback?.corrected_reply ?? reply.slice(0, 1000);
  const note = draftNote ?? annotation.data?.feedback?.note ?? '';
  const resetDraft = () => {
    setCorrectIntent(null);
    setCorrectReply(null);
    setNote(null);
  };

  const save = useMutation({
    mutationFn: (body: Parameters<typeof playground.feedback>[1]) => playground.feedback(messageId, body),
    onSuccess: (r, body) => {
      client.setQueryData(feedbackKey, { feedback: r.annotation });
      setError(null);
      setOpen(false);
      resetDraft();
      setLearned({ items: r.learned ?? [], proposal: Boolean(r.proposal_id) });
      void client.invalidateQueries({ queryKey: ['memory-usage'] });
      onSaved({ kind: body.feedback, proposal: Boolean(r.proposal_id), suggestions: r.suggestion_ids?.length ?? 0 });
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Feedback was not saved'),
  });
  const promote = useMutation({
    mutationFn: () => playground.promote(messageId, { intent, scope }),
    onSuccess: () => { setPromoted(true); setError(null); },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not save the example'),
  });

  const chip = (active: boolean, tone: 'good' | 'bad' | 'fix') => cn(
    'h-7 px-2 inline-flex items-center gap-1 rounded-md border text-[11px] transition-colors disabled:opacity-50',
    active
      ? tone === 'good' ? 'bg-success/15 border-success/30 text-success' : tone === 'bad' ? 'bg-danger/15 border-danger/30 text-danger' : 'bg-info/15 border-info/30 text-info'
      : 'border-transparent text-muted-2 hover:text-foreground hover:bg-surface-2',
  );

  return (
    <div className="px-1 space-y-2 w-full">
      <div className="flex flex-wrap items-center gap-1">
        <button type="button" className={chip(value?.kind === 'up', 'good')} aria-pressed={value?.kind === 'up'} disabled={save.isPending}
          onClick={() => save.mutate({ feedback: 'up' })}><ThumbsUp size={12} /> Good</button>
        <button type="button" className={chip(value?.kind === 'down', 'bad')} aria-pressed={value?.kind === 'down'} disabled={save.isPending}
          onClick={() => save.mutate({ feedback: 'down' })}><ThumbsDown size={12} /> Bad</button>
        <button type="button" className={chip(value?.kind === 'correction' || open, 'fix')} aria-expanded={open}
          disabled={save.isPending} onClick={() => { resetDraft(); setOpen((v) => !v); }}><PencilLine size={12} /> Annotate</button>
        {canPromote && (
          <button type="button" className={chip(promoted, 'good')} disabled={promoted || promote.isPending}
            title="Keep this reply as an approved example for this intent" onClick={() => promote.mutate()}>
            {promoted ? <Check size={12} /> : <BookmarkPlus size={12} />} {promoted ? 'Saved as example' : 'Save as example'}
          </button>
        )}
        {(value?.proposal || (value?.suggestions ?? 0) > 0) && (
          <Link href="/review?tab=suggestions" className="text-[11px] text-brand-300 hover:underline">Sent to Review</Link>
        )}
      </div>

      {open && (
        <form
          className="rounded-lg border border-border bg-surface-2/60 p-3 space-y-2.5 max-w-xl animate-up-fast"
          onSubmit={(e) => {
            e.preventDefault();
            if (!annotation.isSuccess || save.isPending) return;
            const changedReply = correctReply.trim() && correctReply.trim() !== reply.slice(0, 1000).trim() ? correctReply.trim() : undefined;
            const savedNote = annotation.data?.feedback?.note ?? '';
            const changedIntent = correctIntent && correctIntent !== intent ? correctIntent : '';
            // A note alone keeps the current rating; nothing changed means nothing to save.
            if (!changedIntent && !changedReply && note.trim() === savedNote.trim()) { setOpen(false); return; }
            save.mutate({
              feedback: changedIntent || changedReply ? 'correction' : value?.kind ?? 'down',
              corrected_intent: changedIntent || null,
              corrected_reply: changedReply || null,
              note: note.trim() || null,
            });
          }}
        >
          <div>
            <label htmlFor={`ci-${messageId}`} className="text-[11px] text-muted">Right intent</label>
            <Select id={`ci-${messageId}`} className="h-8 text-xs mt-1" value={correctIntent} onChange={(e) => setCorrectIntent(e.target.value)}>
              <option value="">Keep {intent ?? 'the intent'}</option>
              {intents.data?.intents.map((i) => <option key={i.id} value={i.name}>{i.name} ({i.scope})</option>)}
            </Select>
          </div>
          <div>
            <label htmlFor={`cr-${messageId}`} className="text-[11px] text-muted">Better reply</label>
            <Textarea id={`cr-${messageId}`} rows={3} maxLength={1000} className="text-xs mt-1" value={correctReply} onChange={(e) => setCorrectReply(e.target.value)} />
          </div>
          <div>
            <label htmlFor={`cn-${messageId}`} className="text-[11px] text-muted">Note for the reviewer</label>
            <Textarea id={`cn-${messageId}`} rows={2} maxLength={1000} className="text-xs mt-1" value={note} onChange={(e) => setNote(e.target.value)} placeholder="What was wrong, and why" />
          </div>
          <div className="flex gap-2">
            <Button size="sm" type="submit" disabled={save.isPending || !annotation.isSuccess}>Save annotation</Button>
            <Button size="sm" type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
          </div>
          {annotation.isPending && <p role="status" className="text-xs text-muted">Loading annotation…</p>}
          <FormStatus error={annotation.error} />
        </form>
      )}
      {learned && <Learned items={learned.items} proposal={learned.proposal} onClose={() => setLearned(null)} />}
      <FormStatus error={error} />
    </div>
  );
}

const STORE_LABEL: Record<LearnedItem['store'], string> = { procedure: 'Procedure', knowledge: 'Fact', example: 'Example', phrasing: 'Phrasing' };

/** After a rating: the memory this reply used and how the rating moved it. */
function Learned({ items, proposal, onClose }: { items: LearnedItem[]; proposal: boolean; onClose: () => void }) {
  return (
    <div role="status" className="rounded-lg border border-border bg-surface-2/60 p-2.5 text-[11px] space-y-1 max-w-xl animate-up-fast">
      <div className="flex items-center gap-2">
        <b className="text-xs">What the agent learned</b>
        <button type="button" className="ml-auto text-muted-2 hover:text-foreground" onClick={onClose} aria-label="Hide what the agent learned">Hide</button>
      </div>
      {items.length === 0 && !proposal && <p className="text-muted">This reply used no stored memory, so the rating is kept for review and reports only.</p>}
      {items.slice(0, 6).map((i) => (
        <p key={i.id} className="flex gap-1.5">
          <span className="text-muted-2 shrink-0">{STORE_LABEL[i.store]}</span>
          <span className="min-w-0 truncate" title={i.label}>{i.label}</span>
          <span className="ml-auto shrink-0 tnum text-muted">
            {i.weight_before != null && i.weight_after != null && i.weight_before !== i.weight_after
              ? <>weight {i.weight_before.toFixed(2)} → <span className={i.weight_after > i.weight_before ? 'text-success' : 'text-danger'}>{i.weight_after.toFixed(2)}</span></>
              : `${i.good} good · ${i.bad} bad`}
          </span>
        </p>
      ))}
      {proposal && <p className="text-muted">The customer&apos;s message was sent to Review as a proposal, so a trainer can draft an intent from it.</p>}
    </div>
  );
}
