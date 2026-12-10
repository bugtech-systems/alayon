'use client';
// Inbox detail panes for replies (docs/studio-v2-design.md §7): a held reply to send, correct
// or discard; a rated reply to save as an Example; a trainer's pick to approve or reject.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Check, ThumbsDown, ThumbsUp, X } from 'lucide-react';
import { api } from '@/lib/api/client';
import { LANGUAGES, memory } from '@/lib/api/memory';
import { playground, suggestions, type SuggestionLearned } from '@/lib/api/turns';
import type { InboxItem } from '@/lib/api/review';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Field } from '@/components/ui/Field';
import { Select } from '@/components/ui/Select';
import { Textarea } from '@/components/ui/Input';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';
import { LearnedDiff } from './LearnedDiff';
import { dateTime } from '@/lib/format';

const useRefresh = () => {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ['review-inbox'] });
    void qc.invalidateQueries({ queryKey: ['learning-summary'] });
  };
};

function Meta({ item }: { item: InboxItem }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
      {item.intent && <Badge tone="brand" className="font-mono">{item.intent}</Badge>}
      {item.confidence != null && <span>confidence {Number(item.confidence).toFixed(2)}</span>}
      {item.excluded && <Badge tone="slate">removed from learning</Badge>}
      <span className="ml-auto">{dateTime(item.created_at)}</span>
    </div>
  );
}

export function HeldPane({ item, canSend }: { item: InboxItem; canSend: boolean }) {
  const refresh = useRefresh();
  const original = item.reply ?? '';
  const [reply, setReply] = useState(original);
  const open = item.status === 'open';
  const send = useMutation({ mutationFn: () => api(`/learning/drafts/${encodeURIComponent(item.ref.id)}/send`, { method: 'POST', body: { reply } }), onSuccess: refresh });
  const discard = useMutation({ mutationFn: () => api(`/learning/drafts/${encodeURIComponent(item.ref.id)}/discard`, { method: 'POST', body: {} }), onSuccess: refresh });
  return (
    <div className="space-y-3">
      <Meta item={item} />
      <p className="text-sm"><span className="text-muted">Customer: </span>{item.text}</p>
      <Field label={open ? 'Held reply' : `Reply (${item.raw_status})`} hint={open && reply !== original ? 'Edited: the corrected reply is saved as training.' : undefined}>
        {(f) => <Textarea {...f} rows={3} maxLength={1000} value={reply} disabled={!canSend || !open} onChange={(e) => setReply(e.target.value)} />}
      </Field>
      {canSend && open && (
        <div className="flex gap-2">
          <Button size="sm" onClick={() => send.mutate()} disabled={!reply.trim() || send.isPending}>{reply !== original ? 'Send corrected reply' : 'Send reply'}</Button>
          <Button size="sm" variant="ghost" onClick={() => discard.mutate()} disabled={discard.isPending}>Discard</Button>
        </div>
      )}
      {send.isSuccess && <p role="status" className="text-xs text-success">Sent.</p>}
      <FormStatus error={send.error ?? discard.error} />
    </div>
  );
}

export function RatingPane({ item, canSave }: { item: InboxItem; canSave: boolean }) {
  const refresh = useRefresh();
  const [intent, setIntent] = useState(item.intent ?? '');
  const [language, setLanguage] = useState<(typeof LANGUAGES)[number]>(guessLanguage(item.text));
  const intents = useQuery({ queryKey: ['pg-intents'], queryFn: playground.intents, staleTime: 300_000, enabled: canSave });
  const usable = item.text && (item.rating === 'up' || item.rating === 'correction');
  const save = useMutation({
    mutationFn: () => memory.saveExample({ intent, stage: 'respond', language, customer: item.text ?? '', reply: item.reply ?? '', template: null, tone: [], quality: 1 }),
    onSuccess: refresh,
  });
  return (
    <div className="space-y-2 text-sm">
      <div className="flex items-center gap-2 text-xs text-muted">
        {item.rating === 'up' ? <ThumbsUp size={13} className="text-success" /> : <ThumbsDown size={13} className="text-danger" />}
        <span>{item.title}</span>
      </div>
      <Meta item={item} />
      {item.text && <p><span className="text-muted">Customer: </span>{item.text}</p>}
      <p><span className={item.rating === 'correction' ? 'text-success' : 'text-muted'}>{item.rating === 'correction' ? 'Better reply: ' : 'Agent: '}</span>{item.reply}</p>
      {item.note && <p className="text-xs text-muted">Note: {item.note}</p>}
      {item.rating === 'down' && <p className="text-xs text-muted">A bad reply teaches nothing on its own: open its conversation under Sessions to propose a fix, or correct it in the Playground.</p>}
      {canSave && usable && item.status === 'open' && !item.excluded && (
        <div className="pt-1 flex flex-wrap items-center gap-2">
          <label className="sr-only" htmlFor={`rx-i-${item.id}`}>Intent for the example</label>
          <Select id={`rx-i-${item.id}`} className="h-8 w-48 text-xs" value={intent} onChange={(e) => setIntent(e.target.value)} disabled={save.isSuccess}>
            <option value="">Choose an intent…</option>
            {intents.data?.intents.map((i) => <option key={i.id} value={i.name}>{i.name}</option>)}
          </Select>
          <label className="sr-only" htmlFor={`rx-l-${item.id}`}>Language</label>
          <Select id={`rx-l-${item.id}`} className="h-8 w-28 text-xs" value={language} onChange={(e) => setLanguage(e.target.value as typeof language)} disabled={save.isSuccess}>
            {LANGUAGES.map((l) => <option key={l} value={l}>{l}</option>)}
          </Select>
          <Button size="sm" variant="secondary" onClick={() => save.mutate()} disabled={!intent || save.isPending || save.isSuccess}>
            {save.isSuccess ? 'Saved to Examples' : 'Save as example'}
          </Button>
        </div>
      )}
      <FormStatus error={save.error} />
    </div>
  );
}

export function PickPane({ item, canApprove }: { item: InboxItem; canApprove: boolean }) {
  const refresh = useRefresh();
  const list = useQuery({ queryKey: ['suggestions', 'all'], queryFn: () => suggestions.list('all') });
  const [learned, setLearned] = useState<SuggestionLearned | null>(null);
  const approve = useMutation({ mutationFn: () => suggestions.approve(item.ref.id), onSuccess: (r) => { setLearned(r.learned); refresh(); } });
  const reject = useMutation({ mutationFn: () => suggestions.reject(item.ref.id), onSuccess: refresh });
  if (list.isLoading) return <Loading rows={3} />;
  if (list.isError) return <LoadError what="the pick" error={list.error} onRetry={() => list.refetch()} className="p-0" />;
  const row = list.data?.rows.find((r) => r.id === item.ref.id);
  const open = item.status === 'open' && !learned && !reject.isSuccess;
  return (
    <div className="space-y-2 text-sm">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
        {row?.kind === 'intent_example' ? (
          <>
            {row.from_intent && <Badge className="font-mono line-through decoration-danger/70">{row.from_intent}</Badge>}
            <ArrowRight size={12} aria-label="changed to" />
            <Badge tone="brand" className="font-mono">{row.intent}</Badge>
          </>
        ) : item.intent && <Badge className="font-mono">{item.intent}</Badge>}
        {row?.created_by && <span>by {row.created_by}</span>}
        {item.excluded && <Badge tone="slate">removed from learning</Badge>}
        <span className="ml-auto">{dateTime(item.created_at)}</span>
      </div>
      <p className="text-xs text-muted">{item.title}</p>
      <p><span className="text-muted">Customer: </span>{item.text}</p>
      {row?.original_reply && row.kind !== 'intent_example' && (
        <p className={row.response_text && row.response_text !== row.original_reply ? 'text-muted line-through decoration-danger/50' : 'text-muted'}>Agent: {row.original_reply}</p>
      )}
      {row?.response_text && row.response_text !== row.original_reply && (
        <p><span className="text-success">{row.kind === 'intent_example' ? 'Reply after the re-run: ' : 'Picked reply: '}</span>{row.response_text}</p>
      )}
      {row?.note && <p className="text-xs text-muted">Note: {row.note}</p>}
      {canApprove && open && (
        <div className="flex gap-2 pt-1">
          <Button size="sm" onClick={() => approve.mutate()} disabled={approve.isPending || reject.isPending}><Check size={13} /> Approve</Button>
          <Button size="sm" variant="ghost" onClick={() => reject.mutate()} disabled={approve.isPending || reject.isPending}><X size={13} /> Reject</Button>
        </div>
      )}
      {!canApprove && open && <p className="text-xs text-muted">Owners and managers approve picks.</p>}
      {reject.isSuccess && <p role="status" className="text-xs text-muted">Rejected.</p>}
      <FormStatus error={approve.error ?? reject.error} />
      {(learned ?? row?.result) && <LearnedDiff l={(learned ?? row?.result)!} />}
    </div>
  );
}

/** A first guess at a message's language for a saved example; the reviewer can change it. */
function guessLanguage(text: string | null | undefined): (typeof LANGUAGES)[number] {
  const words = String(text ?? '').toLowerCase().match(/[a-zñ']+/g) ?? [];
  const tl = words.filter((w) => /^(po|opo|ako|ko|mo|ng|na|sa|ang|mga|magkano|pa|ba|kayo|naman|lang|bukas|ngayon|salamat|oo|hindi|wala|meron)$/.test(w)).length;
  if (!words.length || !tl) return 'english';
  return tl / words.length > 0.5 ? 'tagalog' : 'taglish';
}
