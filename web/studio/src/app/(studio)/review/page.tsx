'use client';
// Review: the work queue that trains the agent.
//   Proposals      messages no intent covered. "Draft intent" asks the model for a complete
//                  intent form (checked by the API); owners and managers approve it, which
//                  runs the eval gate, or reject it.
//   Held replies   Guided Train Mode holds replies to new kinds of questions: send as is,
//                  correct them, or discard.
//   Rated replies  thumbs up/down from Chat and the Playground; a corrected reply can be
//                  saved as an Example in Memory.
//   Suggestions    trainer picks (intent re-runs, preferred replies, corrections); approving
//                  one writes memory and shows what changed.
import { Suspense, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Inbox, MessageSquareWarning, Sparkles, ThumbsDown, ThumbsUp } from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can } from '@/lib/auth/roles';
import { api } from '@/lib/api/client';
import { intentsApi, slotsOf, type IntentCheck } from '@/lib/api/studio';
import { LANGUAGES, memory } from '@/lib/api/memory';
import { playground, suggestions } from '@/lib/api/turns';
import { SuggestionsTab } from '@/components/review/SuggestionsTab';
import { Page, PageHeader } from '@/components/layout/Page';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Empty } from '@/components/ui/Empty';
import { Field } from '@/components/ui/Field';
import { Select } from '@/components/ui/Select';
import { Sheet } from '@/components/ui/Sheet';
import { Tabs } from '@/components/ui/Tabs';
import { Textarea } from '@/components/ui/Input';
import { IntentForm, type IntentDraftSeed, type IntentFormState } from '@/components/intents/IntentForm';
import { cn } from '@/lib/cn';
import { dateTime } from '@/lib/format';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';

type Tab = 'proposals' | 'held' | 'rated' | 'suggestions';
const TABS: Tab[] = ['proposals', 'held', 'rated', 'suggestions'];

export default function ReviewPage() {
  return <Suspense><Review /></Suspense>;
}

function Review() {
  const { session } = useAuth();
  const role = session?.user.role;
  // /review?tab=suggestions opens a tab directly (the Playground links here after a pick).
  const params = useSearchParams();
  const [tab, setTab] = useState<Tab>(() => {
    const t = params.get('tab') as Tab | null;
    return t && TABS.includes(t) ? t : 'proposals';
  });
  const pendingPicks = useQuery({ queryKey: ['suggestions', 'pending'], queryFn: () => suggestions.list('pending') });
  const summary = useQuery({
    queryKey: ['learning-summary'],
    queryFn: () => api<{ proposals: { pending: number; ready: number; eval_failed: number }; drafts: { pending: number } }>('/learning/summary'),
  });
  const open = summary.data ? summary.data.proposals.pending + summary.data.proposals.ready + summary.data.proposals.eval_failed : null;
  const count = (n: number | null | undefined) => (n ? <Badge tone="yellow" className="ml-1">{n}</Badge> : undefined);

  return (
    <Page>
      <PageHeader title="Review" description="Teach the agent from real conversations: approve new intents, check held replies and learn from ratings." />
      <Card>
        <Tabs<Tab> value={tab} onChange={setTab} tabs={[
          { key: 'proposals', label: 'Proposals', badge: count(open) },
          { key: 'held', label: 'Held replies', badge: count(summary.data?.drafts.pending) },
          { key: 'suggestions', label: 'Suggestions', badge: count(pendingPicks.data?.pending) },
          { key: 'rated', label: 'Rated replies' },
        ]}>
          {tab === 'proposals' && <Proposals canDraft={can(role, 'review.work')} canApprove={can(role, 'review.approve')} />}
          {tab === 'held' && <HeldReplies canSend={can(role, 'review.work')} />}
          {tab === 'rated' && <RatedReplies canSave={can(role, 'memory.edit')} />}
          {tab === 'suggestions' && <SuggestionsTab canApprove={can(role, 'review.approve')} />}
        </Tabs>
      </Card>
    </Page>
  );
}

/* ── Proposals ─────────────────────────────────────────────────────────── */

type Proposal = {
  id: string; utterance: string; status: string; suggested_name: string | null; review_note?: string | null;
  cluster_size?: number; distinct_sessions?: number; confidence?: number | string | null; created_at?: number;
  eval?: {
    passed?: boolean; new_intent_accuracy?: number | null; regression_accuracy?: number | null; regression_floor?: number | null;
    error?: string; failures?: Array<{ text: string; expected: string; got: string | null; set: string }>;
  } | null;
  suggested?: { intent_draft?: DraftResult } | null;
};
type Detail = { proposal: Proposal; cluster: Pick<Proposal, 'id' | 'utterance' | 'status'>[] };
type Draft = Record<string, unknown> & { name: string; slot_schema?: unknown; procedure_steps?: Array<{ instruction: string; tool: string | null }>; knowledge_needed?: string[] };
type DraftResult = { draft: Draft | null; checks: IntentCheck[]; model?: string | null; drafted_by?: 'model' | 'baseline' };

const OPEN = ['pending', 'ready', 'eval_failed'];
const STATUS_TONE: Record<string, 'yellow' | 'green' | 'red' | 'slate' | 'blue'> = {
  pending: 'slate', ready: 'yellow', evaluating: 'blue', approved: 'green', eval_failed: 'red', rejected: 'slate',
};

function formFromDraft(d: Draft): Partial<IntentFormState> {
  const s = (k: string) => (d[k] == null ? '' : String(d[k]));
  return {
    name: d.name, title: s('title'), description: s('description'), scope: s('scope') || 'general',
    priority: Number(d.priority ?? 50), flow_mode: d.flow_mode === 'open' ? 'open' : 'guided', is_terminal: Boolean(d.is_terminal),
    confidence_threshold: d.confidence_threshold == null ? '0.55' : String(d.confidence_threshold),
    slots: slotsOf(d.slot_schema), tool_name: s('tool_name'),
    tool_payload_map: (d.tool_payload_map as Record<string, string>) ?? {},
    confirmation_required: Boolean(d.confirmation_required), confirmation_template: s('confirmation_template'),
    response_template: s('response_template'), fallback_message: s('fallback_message'),
    next_intents: Array.isArray(d.next_intents) ? (d.next_intents as string[]) : [],
    examples: Array.isArray(d.examples) ? (d.examples as string[]) : [],
  };
}

function Proposals({ canDraft, canApprove }: { canDraft: boolean; canApprove: boolean }) {
  const qc = useQueryClient();
  const [status, setStatus] = useState('open');
  const [selected, setSelected] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const list = useQuery({
    queryKey: ['proposals', 'list', status],
    queryFn: ({ signal }) => api<{ rows: Proposal[] }>(`/learning/proposals${status === 'all' ? '' : `?status=${status}`}`, { signal }),
  });
  const detail = useQuery({
    queryKey: ['proposals', 'detail', selected],
    queryFn: ({ signal }) => api<Detail>(`/learning/proposals/${encodeURIComponent(selected)}`, { signal }),
    enabled: Boolean(selected),
  });
  const done = (text: string) => {
    setNotice(text); setSelected('');
    void qc.invalidateQueries({ queryKey: ['proposals'] });
    void qc.invalidateQueries({ queryKey: ['learning-summary'] });
  };
  const group = useMutation({
    mutationFn: () => api('/learning/proposals/cluster', { method: 'POST', body: {} }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['proposals'] }),
  });
  const rows = list.data?.rows ?? [];

  return (
    <div className="grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] divide-y lg:divide-y-0 lg:divide-x divide-border min-h-[420px]">
      <div className="min-w-0">
        <div className="flex items-center gap-2 p-3 border-b border-border">
          <label htmlFor="proposal-status" className="text-xs text-muted">Show</label>
          <Select id="proposal-status" className="w-auto" value={status} onChange={(e) => { setStatus(e.target.value); setSelected(''); }}>
            <option value="open">Open for review</option>
            <option value="ready">Ready (clustered)</option>
            <option value="eval_failed">Failed the eval gate</option>
            <option value="approved">Approved</option>
            <option value="rejected">Rejected</option>
            <option value="all">All</option>
          </Select>
          <Button size="sm" variant="ghost" className="ml-auto" onClick={() => group.mutate()} disabled={!canDraft || group.isPending}>
            {group.isPending ? 'Grouping…' : 'Group similar'}
          </Button>
        </div>
        <FormStatus className="px-3 py-2 border-b border-border" error={group.error} />
        {notice && <p role="status" className="px-3 py-2 text-xs text-success border-b border-border">{notice}</p>}
        {list.isLoading ? <Loading className="p-3" />
          : list.isError ? <LoadError what="the proposals" error={list.error} onRetry={() => list.refetch()} className="p-3" />
          : rows.length === 0 ? <Empty icon={<Inbox size={18} />} title="Nothing to review" description="Messages the agent could not place show up here. Train Mode (Settings) decides when they are recorded." />
          : (
            <ul className="divide-y divide-border">
              {rows.map((r) => (
                <li key={r.id}>
                  <button type="button" aria-pressed={r.id === selected} onClick={() => { setSelected(r.id); setNotice(null); }}
                    className={cn('w-full text-left px-3 py-2.5 hover:bg-surface-2/60', r.id === selected && 'bg-surface-2')}>
                    <span className="block text-sm break-words">{r.utterance}</span>
                    <span className="flex flex-wrap items-center gap-1.5 mt-1 text-[11px] text-muted">
                      <Badge tone={STATUS_TONE[r.status] ?? 'slate'}>{r.status.replace(/_/g, ' ')}</Badge>
                      {r.suggested_name && <span className="font-mono">{r.suggested_name}</span>}
                      {(r.cluster_size ?? 1) > 1 && <span>{r.cluster_size} messages · {r.distinct_sessions} customers</span>}
                      {r.suggested?.intent_draft && <Badge tone="purple"><Sparkles size={10} /> drafted</Badge>}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
      </div>
      <div className="min-w-0 p-4">
        {!selected ? <p className="text-sm text-muted">Pick a proposal to see its messages and draft an intent from it.</p>
          : detail.isLoading ? <Loading rows={4} />
          : detail.isError ? <LoadError what="the proposal" error={detail.error} onRetry={() => detail.refetch()} className="p-0" />
          : detail.data && <ProposalDetail key={selected} detail={detail.data} canDraft={canDraft} canApprove={canApprove} onDone={done} />}
      </div>
    </div>
  );
}

function ProposalDetail({ detail, canDraft, canApprove, onDone }: { detail: Detail; canDraft: boolean; canApprove: boolean; onDone: (t: string) => void }) {
  const { proposal: p, cluster } = detail;
  const [draft, setDraft] = useState<DraftResult | null>(p.suggested?.intent_draft ?? null);
  const [formOpen, setFormOpen] = useState(false);
  const [note, setNote] = useState('');
  const isOpen = OPEN.includes(p.status);
  const makeDraft = useMutation({
    mutationFn: () => api<DraftResult>(`/learning/proposals/${encodeURIComponent(p.id)}/draft`, { method: 'POST', body: {} }),
    onSuccess: (r) => { setDraft(r); setFormOpen(true); },
  });
  const reject = useMutation({
    mutationFn: () => api(`/learning/proposals/${encodeURIComponent(p.id)}/reject`, { method: 'POST', body: { note: note.trim() } }),
    onSuccess: () => onDone('Proposal rejected.'),
  });

  return (
    <div className="space-y-4">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={STATUS_TONE[p.status] ?? 'slate'}>{p.status.replace(/_/g, ' ')}</Badge>
          {p.confidence != null && <span className="text-xs text-muted">agent confidence {Number(p.confidence).toFixed(2)}</span>}
          <span className="text-xs text-muted ml-auto">{dateTime(p.created_at)}</span>
        </div>
        <p className="text-sm mt-2 break-words">{p.utterance}</p>
        {p.review_note && <p className="text-xs text-muted mt-1">Note: {p.review_note}</p>}
        {p.eval && (
          <p className={cn('text-xs mt-1', p.eval.passed ? 'text-success' : 'text-danger')}>
            Eval gate {p.eval.passed ? 'passed' : 'failed'}: new intent {pct(p.eval.new_intent_accuracy)}, other intents {pct(p.eval.regression_accuracy)}
          </p>
        )}
        {p.eval?.error && <p role="alert" className="text-xs text-danger mt-1">{p.eval.error}</p>}
        {p.eval && !p.eval.passed && !p.eval.error && (p.eval.failures?.length ?? 0) > 0 && (
          <details className="text-xs mt-1">
            <summary className="cursor-pointer text-muted">Messages the agent got wrong ({p.eval.failures!.length})</summary>
            <ul className="mt-1 space-y-0.5">
              {p.eval.failures!.slice(0, 10).map((f, i) => (
                <li key={i}>“{f.text}”: expected <span className="font-mono">{f.expected}</span>, got <span className="font-mono">{f.got ?? 'nothing'}</span>{f.set === 'regression' ? ' (existing intent)' : ''}</li>
              ))}
            </ul>
          </details>
        )}
      </div>
      <div>
        <h3 className="text-xs font-medium text-muted mb-1">Messages in this group ({cluster.length})</h3>
        <ul className="text-sm space-y-1 list-disc pl-5 max-h-48 overflow-y-auto">{cluster.map((c) => <li key={c.id} className="break-words">{c.utterance}</li>)}</ul>
      </div>
      {isOpen && canDraft && (
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => makeDraft.mutate()} disabled={makeDraft.isPending}>
            <Sparkles size={14} /> {makeDraft.isPending ? 'Drafting… (up to a minute)' : draft ? 'Draft again' : 'Draft intent'}
          </Button>
          {draft?.draft && <Button variant="secondary" onClick={() => setFormOpen(true)}>Open draft</Button>}
        </div>
      )}
      <FormStatus error={makeDraft.error} />
      {draft && !formOpen && <DraftSummary draft={draft} />}
      {isOpen && canApprove && (
        <div className="border-t border-border pt-3 space-y-2">
          <Field label="Reject with a note" hint="Why this should not become an intent (spam, already covered, out of scope).">
            {(f) => <Textarea {...f} rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />}
          </Field>
          <Button size="sm" variant="danger" onClick={() => reject.mutate()} disabled={reject.isPending}>Reject proposal</Button>
          <FormStatus error={reject.error} />
        </div>
      )}
      {!canApprove && isOpen && <p className="text-xs text-muted">Owners and managers approve or reject proposals.</p>}
      {formOpen && draft?.draft && (
        <DraftSheet proposalId={p.id} result={draft} canApprove={canApprove} onClose={() => setFormOpen(false)}
          onApproved={() => onDone(`Approved ${draft.draft!.name}. The eval gate is checking it.`)} />
      )}
    </div>
  );
}

const pct = (v: number | null | undefined) => (v == null ? 'n/a' : `${Math.round(v * 100)}%`);

function DraftSummary({ draft }: { draft: DraftResult }) {
  const errors = draft.checks.filter((c) => c.level === 'error').length;
  const warnings = draft.checks.filter((c) => c.level === 'warning').length;
  return (
    <div className="rounded-lg border border-border p-3 text-xs space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-sm">{draft.draft?.name}</span>
        <Badge tone={draft.drafted_by === 'model' ? 'purple' : 'slate'}>{draft.drafted_by === 'model' ? `drafted by ${draft.model ?? 'the model'}` : 'starting draft'}</Badge>
        {errors > 0 && <Badge tone="red">{errors} to fix</Badge>}
        {warnings > 0 && <Badge tone="yellow">{warnings} notes</Badge>}
      </div>
      {draft.draft?.description != null && <p className="text-muted">{String(draft.draft.description)}</p>}
    </div>
  );
}

function DraftSheet({ proposalId, result, canApprove, onClose, onApproved }: {
  proposalId: string; result: DraftResult; canApprove: boolean; onClose: () => void; onApproved: () => void;
}) {
  const qc = useQueryClient();
  const catalog = useQuery({ queryKey: ['intent-catalog'], queryFn: ({ signal }) => intentsApi.list(signal) });
  const tools = useQuery({ queryKey: ['tool-specs'], queryFn: () => intentsApi.tools(), staleTime: 300_000 });
  const models = useQuery({ queryKey: ['pg-models'], queryFn: () => playground.models(), staleTime: 300_000 });
  const d = result.draft!;
  const seed = useMemo<IntentDraftSeed>(() => ({
    form: formFromDraft(d),
    checks: result.checks,
    generated: result.drafted_by === 'model' ? Object.keys(d).filter((k) => { const v = d[k]; return v != null && v !== '' && !(Array.isArray(v) && !v.length); }) : [],
    submit: {
      label: 'Approve intent',
      run: (form) => api(`/learning/proposals/${encodeURIComponent(proposalId)}/approve`, {
        method: 'POST', body: { ...form, procedure_steps: d.procedure_steps ?? [], knowledge_needed: d.knowledge_needed ?? [] },
      }),
    },
  }), [d, result, proposalId]);
  const rows = catalog.data?.data ?? [];
  const names = rows.map((r) => r.name);
  const scopes = [...new Set(rows.map((r) => r.scope).filter(Boolean) as string[])];
  const modelNames = (models.data?.models ?? []).map((m) => m.name);

  return (
    <Sheet open wide onClose={onClose} title="Draft intent" description="Review every tab. Approving makes it live after the eval gate passes; a failed gate rolls it back.">
      {d.procedure_steps && d.procedure_steps.length > 0 && (
        <div className="mb-3 rounded-lg border border-border p-3 text-xs">
          <p className="font-medium mb-1">Suggested procedure (saved as a draft in Memory on approval)</p>
          <ol className="list-decimal pl-5 space-y-0.5 text-muted">{d.procedure_steps.map((s, i) => <li key={i}>{s.instruction}{s.tool && <span className="font-mono text-info"> · {s.tool}</span>}</li>)}</ol>
          {d.knowledge_needed && d.knowledge_needed.length > 0 && <p className="mt-2 text-muted">Facts to add in Memory &gt; Knowledge: {d.knowledge_needed.join('; ')}</p>}
        </div>
      )}
      <div className="h-[70vh] rounded-lg border border-border overflow-hidden">
        <IntentForm row={null} seed={seed} tools={tools.data?.tools ?? []} intentNames={names} scopes={scopes} models={modelNames}
          canEdit={canApprove} canRestore={false}
          onSaved={() => { void qc.invalidateQueries({ queryKey: ['intent-catalog'] }); onApproved(); onClose(); }}
          onDeleted={onClose} />
      </div>
    </Sheet>
  );
}

/* ── Held replies (Guided Train Mode) ──────────────────────────────────── */

type HeldReply = { id: string; user_text: string; draft_reply: string | null; predicted_intent: string | null; confidence: number | string | null; contact_number: string | null; created_at: number };

function HeldReplies({ canSend }: { canSend: boolean }) {
  const list = useQuery({ queryKey: ['held-replies'], queryFn: () => api<{ rows: HeldReply[] }>('/learning/drafts?status=pending') });
  const rows = list.data?.rows ?? [];
  if (list.isLoading) return <Loading className="p-4" />;
  if (list.isError) return <LoadError what="the held replies" error={list.error} onRetry={() => list.refetch()} />;
  if (!rows.length) return <Empty icon={<MessageSquareWarning size={18} />} title="No held replies" description="In Guided Train Mode, replies to new kinds of questions wait here before they reach the customer." />;
  return <ul className="divide-y divide-border">{rows.map((r) => <HeldRow key={r.id} row={r} canSend={canSend} />)}</ul>;
}

function HeldRow({ row, canSend }: { row: HeldReply; canSend: boolean }) {
  const qc = useQueryClient();
  const [reply, setReply] = useState(row.draft_reply ?? '');
  const refresh = () => { void qc.invalidateQueries({ queryKey: ['held-replies'] }); void qc.invalidateQueries({ queryKey: ['learning-summary'] }); };
  const send = useMutation({ mutationFn: () => api(`/learning/drafts/${encodeURIComponent(row.id)}/send`, { method: 'POST', body: { reply } }), onSuccess: refresh });
  const discard = useMutation({ mutationFn: () => api(`/learning/drafts/${encodeURIComponent(row.id)}/discard`, { method: 'POST', body: {} }), onSuccess: refresh });
  return (
    <li className="p-4 space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
        {row.predicted_intent && <Badge tone="brand" className="font-mono">{row.predicted_intent}</Badge>}
        {row.confidence != null && <span>confidence {Number(row.confidence).toFixed(2)}</span>}
        <span className="ml-auto">{dateTime(row.created_at)}</span>
      </div>
      <p className="text-sm"><span className="text-muted">Customer: </span>{row.user_text}</p>
      <Field label="Reply" hint={reply !== (row.draft_reply ?? '') ? 'Edited: the corrected reply is saved as training.' : undefined}>
        {(f) => <Textarea {...f} rows={3} maxLength={1000} value={reply} disabled={!canSend} onChange={(e) => setReply(e.target.value)} />}
      </Field>
      {canSend && (
        <div className="flex gap-2">
          <Button size="sm" onClick={() => send.mutate()} disabled={!reply.trim() || send.isPending}>{reply !== (row.draft_reply ?? '') ? 'Send corrected reply' : 'Send reply'}</Button>
          <Button size="sm" variant="ghost" onClick={() => discard.mutate()} disabled={discard.isPending}>Discard</Button>
        </div>
      )}
      <FormStatus error={send.error ?? discard.error} />
    </li>
  );
}

/* ── Rated replies ─────────────────────────────────────────────────────── */

type Rated = {
  id: string; message_id: string; feedback: 'up' | 'down' | 'correction'; corrected_intent: string | null; corrected_reply: string | null;
  note: string | null; created_by: string | null; updated_at: number; reply: string | null; intent: string | null; channel: string | null; user_text: string | null;
};

function RatedReplies({ canSave }: { canSave: boolean }) {
  const [rating, setRating] = useState('down');
  const list = useQuery({ queryKey: ['rated-replies', rating], queryFn: () => api<{ rows: Rated[] }>(`/learning/feedback?rating=${rating}&limit=200`) });
  const rows = list.data?.rows ?? [];
  return (
    <div>
      <div className="flex items-center gap-2 p-3 border-b border-border">
        <label htmlFor="rating-filter" className="text-xs text-muted">Show</label>
        <Select id="rating-filter" className="w-auto" value={rating} onChange={(e) => setRating(e.target.value)}>
          <option value="down">Thumbs down</option>
          <option value="correction">Corrections</option>
          <option value="up">Thumbs up</option>
          <option value="all">All ratings</option>
        </Select>
        <span className="text-xs text-muted ml-auto">{rows.length} shown</span>
      </div>
      {list.isLoading ? <Loading className="p-4" />
        : list.isError ? <LoadError what="the rated replies" error={list.error} onRetry={() => list.refetch()} />
        : !rows.length ? <Empty title="No rated replies" description="Ratings from the Chat view and the Playground appear here." />
        : <ul className="divide-y divide-border">{rows.map((r) => <RatedRow key={r.id} row={r} canSave={canSave} />)}</ul>}
    </div>
  );
}

function RatedRow({ row, canSave }: { row: Rated; canSave: boolean }) {
  const better = row.corrected_reply?.trim();
  const [intent, setIntent] = useState(row.corrected_intent || row.intent || '');
  const [language, setLanguage] = useState<(typeof LANGUAGES)[number]>(guessLanguage(row.user_text));
  const intents = useQuery({ queryKey: ['pg-intents'], queryFn: playground.intents, staleTime: 300_000, enabled: canSave });
  const save = useMutation({
    mutationFn: () => memory.saveExample({
      intent, stage: 'respond', language,
      customer: row.user_text ?? '', reply: better ?? row.reply ?? '', template: null, tone: [], quality: 1,
    }),
  });
  return (
    <li className="p-4 space-y-1.5 text-sm">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
        {row.feedback === 'up' ? <ThumbsUp size={13} className="text-success" /> : <ThumbsDown size={13} className="text-danger" />}
        {row.intent && <Badge className="font-mono">{row.intent}</Badge>}
        {row.corrected_intent && row.corrected_intent !== row.intent && <Badge tone="yellow" className="font-mono">should be {row.corrected_intent}</Badge>}
        {row.channel && <span>{row.channel}</span>}
        {row.created_by && <span>by {row.created_by}</span>}
        <span className="ml-auto">{dateTime(row.updated_at)}</span>
      </div>
      {row.user_text && <p><span className="text-muted">Customer: </span>{row.user_text}</p>}
      <p><span className="text-muted">Agent: </span>{row.reply}</p>
      {better && <p><span className="text-success">Better reply: </span>{better}</p>}
      {row.note && <p className="text-xs text-muted">Note: {row.note}</p>}
      {canSave && row.user_text && (better || row.feedback === 'up') && (
        <div className="pt-1 flex flex-wrap items-center gap-2">
          <label className="sr-only" htmlFor={`rx-i-${row.id}`}>Intent for the example</label>
          <Select id={`rx-i-${row.id}`} className="h-8 w-48 text-xs" value={intent} onChange={(e) => setIntent(e.target.value)} disabled={save.isSuccess}>
            <option value="">Choose an intent…</option>
            {intents.data?.intents.map((i) => <option key={i.id} value={i.name}>{i.name}</option>)}
          </Select>
          <label className="sr-only" htmlFor={`rx-l-${row.id}`}>Language</label>
          <Select id={`rx-l-${row.id}`} className="h-8 w-28 text-xs" value={language} onChange={(e) => setLanguage(e.target.value as typeof language)} disabled={save.isSuccess}>
            {LANGUAGES.map((l) => <option key={l} value={l}>{l}</option>)}
          </Select>
          <Button size="sm" variant="secondary" onClick={() => save.mutate()} disabled={!intent || save.isPending || save.isSuccess}>
            {save.isSuccess ? 'Saved to Examples' : 'Save as example'}
          </Button>
          <FormStatus className="inline ml-2" error={save.error} />
        </div>
      )}
    </li>
  );
}

/** A first guess at a message's language for a saved example; the reviewer can change it. */
function guessLanguage(text: string | null | undefined): (typeof LANGUAGES)[number] {
  const words = String(text ?? '').toLowerCase().match(/[a-zñ']+/g) ?? [];
  const tl = words.filter((w) => /^(po|opo|ako|ko|mo|ng|na|sa|ang|mga|magkano|pa|ba|kayo|naman|lang|bukas|ngayon|salamat|oo|hindi|wala|meron)$/.test(w)).length;
  if (!words.length || !tl) return 'english';
  return tl / words.length > 0.5 ? 'tagalog' : 'taglish';
}
