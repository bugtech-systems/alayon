'use client';
// Full feedback on a Playground reply: rate it, correct the intent or the reply,
// add a note, or keep it as an approved example. Corrections go to the learning loop.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookmarkPlus, Check, PencilLine, ThumbsDown, ThumbsUp } from 'lucide-react';
import { playground } from '@/lib/api/turns';
import { api, ApiError } from '@/lib/api/client';
import { Button } from '@/components/ui/Button';
import { Select } from '@/components/ui/Select';
import { Textarea } from '@/components/ui/Input';
import { cn } from '@/lib/cn';

export type Feedback = { kind: 'up' | 'down' | 'correction'; proposal?: boolean };

export function FeedbackBar({
  messageId, intent, scope, reply, canPromote, value, onSaved,
}: {
  messageId: string;
  intent: string | null;
  scope: string | null;
  reply: string;
  canPromote: boolean;
  value: Feedback | null;
  onSaved: (f: Feedback) => void;
}) {
  const [open, setOpen] = useState(false);
  const [draftIntent, setCorrectIntent] = useState<string | null>(null);
  const [draftReply, setCorrectReply] = useState<string | null>(null);
  const [draftNote, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [promoted, setPromoted] = useState(false);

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
      onSaved({ kind: body.feedback, proposal: Boolean(r.proposal_id) });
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
        {value?.proposal && <span className="text-[11px] text-muted-2">Sent to review</span>}
      </div>

      {open && (
        <form
          className="rounded-lg border border-border bg-surface-2/60 p-3 space-y-2.5 max-w-xl animate-up-fast"
          onSubmit={(e) => {
            e.preventDefault();
            if (!annotation.isSuccess || save.isPending) return;
            const changedReply = correctReply.trim() && correctReply.trim() !== reply.slice(0, 1000).trim() ? correctReply.trim() : undefined;
            save.mutate({
              feedback: correctIntent || changedReply ? 'correction' : 'down',
              corrected_intent: correctIntent || null,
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
          {annotation.error && <p role="alert" className="text-xs text-danger">{annotation.error.message}</p>}
        </form>
      )}
      {error && <p role="alert" className="text-[11px] text-danger">{error}</p>}
    </div>
  );
}
