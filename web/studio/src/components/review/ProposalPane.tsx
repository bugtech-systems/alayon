'use client';
// One proposal in Review (docs/studio-v2-design.md §5, §7): the messages it came from, what a
// Training turn or Propose drafted (new intent or an improvement to a close one, a typed
// procedure, the answer template), then Customize → "Learned as" → Approve or Reject.
// Approving checks first: nothing goes live until the check passes, then the Intent, its phrasings
// and its procedure go live together. A failed check changes nothing customers see.
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MessageSquareQuote, Pencil, Sparkles } from 'lucide-react';
import { api } from '@/lib/api/client';
import { intentsApi, slotsOf, type IntentCheck, type IntentRow } from '@/lib/api/studio';
import { catalog as memoryCatalog, type ProcedureInput, type ProcedureStep } from '@/lib/api/memory';
import { playground } from '@/lib/api/turns';
import { review, type DraftResult, type IntentDraft, type TrainingProposal } from '@/lib/api/review';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Field } from '@/components/ui/Field';
import { Sheet } from '@/components/ui/Sheet';
import { Textarea } from '@/components/ui/Input';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';
import { IntentForm, formFromRow, type IntentDraftSeed, type IntentFormState } from '@/components/intents/IntentForm';
import { StepSummary } from '@/components/memory/StepSummary';
import { StepEditor, blankStep } from '@/components/memory/ProceduresTab';
import { cn } from '@/lib/cn';
import { dateTime } from '@/lib/format';

type Proposal = {
  id: string; utterance: string; status: string; suggested_name: string | null; review_note?: string | null;
  cluster_size?: number; distinct_sessions?: number; confidence?: number | string | null; created_at?: number;
  session_id?: string | null;
  eval?: {
    passed?: boolean; new_intent_accuracy?: number | null; regression_accuracy?: number | null; regression_floor?: number | null;
    error?: string; failures?: Array<{ text: string; expected: string; got: string | null; set: string }>;
  } | null;
  suggested?: { intent_draft?: DraftResult; proposal?: TrainingProposal | null; learned_as?: string } | null;
};
type Detail = { proposal: Proposal; cluster: Pick<Proposal, 'id' | 'utterance' | 'status'>[] };

const OPEN = ['pending', 'ready', 'eval_failed'];
export const PROPOSAL_TONE: Record<string, 'yellow' | 'green' | 'red' | 'slate' | 'blue'> = {
  pending: 'slate', ready: 'yellow', evaluating: 'blue', approved: 'green', eval_failed: 'red', rejected: 'slate',
};
const pct = (v: number | null | undefined) => (v == null ? 'n/a' : `${Math.round(v * 100)}%`);
const STATUS_LABEL: Record<string, string> = { evaluating: 'checking', eval_failed: 'failed the check' };

function formFromDraft(d: IntentDraft): Partial<IntentFormState> {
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

/** An improvement starts from the intent as it is, plus the new phrasings and slots. */
function formForImprovement(target: IntentRow, t: TrainingProposal): Partial<IntentFormState> {
  const base = formFromRow(target);
  const have = new Set(base.examples.map((e) => e.toLowerCase()));
  const slotNames = new Set(base.slots.map((s) => s.name));
  return {
    ...base,
    examples: [...base.examples, ...(t.change?.add_phrasings ?? []).filter((e) => !have.has(e.toLowerCase()))],
    slots: [...base.slots, ...slotsOf((t.change?.add_slots ?? []).filter((s) => !slotNames.has(s.name)))],
  };
}

export function ProposalPane({ id, canDraft, canApprove, onDone }: { id: string; canDraft: boolean; canApprove: boolean; onDone: (t: string) => void }) {
  const detail = useQuery({
    queryKey: ['proposals', 'detail', id],
    queryFn: ({ signal }) => api<Detail>(`/learning/proposals/${encodeURIComponent(id)}`, { signal }),
  });
  if (detail.isLoading) return <Loading rows={4} />;
  if (detail.isError || !detail.data) return <LoadError what="the proposal" error={detail.error} onRetry={() => detail.refetch()} className="p-0" />;
  return <ProposalDetail key={id} detail={detail.data} canDraft={canDraft} canApprove={canApprove} onDone={onDone} />;
}

function ProposalDetail({ detail, canDraft, canApprove, onDone }: { detail: Detail; canDraft: boolean; canApprove: boolean; onDone: (t: string) => void }) {
  const qc = useQueryClient();
  const { proposal: p, cluster } = detail;
  const [draft, setDraft] = useState<DraftResult | null>(p.suggested?.intent_draft ?? null);
  const [training, setTraining] = useState<TrainingProposal | null>(p.suggested?.proposal ?? null);
  const [formOpen, setFormOpen] = useState(false);
  const [note, setNote] = useState('');
  const isOpen = OPEN.includes(p.status);
  const makeDraft = useMutation({
    mutationFn: () => review.draft(p.id),
    onSuccess: (r) => {
      setDraft(r.intent_draft); setTraining(r.proposal); setFormOpen(true);
      void qc.invalidateQueries({ queryKey: ['review-inbox'] });
    },
  });
  const reject = useMutation({
    mutationFn: () => api(`/learning/proposals/${encodeURIComponent(p.id)}/reject`, { method: 'POST', body: { note: note.trim() } }),
    onSuccess: () => onDone('Proposal rejected. The same message will not be proposed again for 30 days.'),
  });

  return (
    <div className="space-y-4">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={PROPOSAL_TONE[p.status] ?? 'slate'}>{STATUS_LABEL[p.status] ?? p.status.replace(/_/g, ' ')}</Badge>
          {p.confidence != null && <span className="text-xs text-muted">agent confidence {Number(p.confidence).toFixed(2)}</span>}
          <span className="text-xs text-muted ml-auto">{dateTime(p.created_at)}</span>
        </div>
        <p className="text-sm mt-2 break-words">{p.utterance}</p>
        {p.review_note && <p className="text-xs text-muted mt-1">Note: {p.review_note}</p>}
        {p.suggested?.learned_as && <p className="text-xs text-muted mt-1"><span className="text-muted-2">Learned as:</span> {p.suggested.learned_as}</p>}
        {p.eval && (
          <p className={cn('text-xs mt-1', p.eval.passed ? 'text-success' : 'text-danger')}>
            Check {p.eval.passed ? 'passed' : 'failed'}: new intent {pct(p.eval.new_intent_accuracy)}, other intents {pct(p.eval.regression_accuracy)}
            {p.eval.passed ? '. It is live.' : '. Nothing went live.'}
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
      {cluster.length > 1 && (
        <div>
          <h3 className="text-xs font-medium text-muted mb-1">Messages in this group ({cluster.length})</h3>
          <ul className="text-sm space-y-1 list-disc pl-5 max-h-48 overflow-y-auto">{cluster.map((c) => <li key={c.id} className="break-words">{c.utterance}</li>)}</ul>
        </div>
      )}
      {training && <TrainingSummary t={training} />}
      {draft && !training && <DraftSummary draft={draft} />}
      {isOpen && canDraft && (
        <div className="flex flex-wrap gap-2">
          {draft?.draft && <Button onClick={() => setFormOpen(true)}><Pencil size={14} /> Customize and approve</Button>}
          <Button variant={draft ? 'secondary' : 'primary'} onClick={() => makeDraft.mutate()} disabled={makeDraft.isPending}>
            <Sparkles size={14} /> {makeDraft.isPending ? 'Drafting… (up to a minute)' : draft ? 'Draft again' : 'Draft intent'}
          </Button>
        </div>
      )}
      <FormStatus error={makeDraft.error} />
      {isOpen && canApprove && (
        <div className="border-t border-border pt-3 space-y-2">
          <Field label="Reject with a note" hint="Why this should not become an intent (spam, already covered, out of scope). The same message is not proposed again for 30 days.">
            {(f) => <Textarea {...f} rows={2} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />}
          </Field>
          <Button size="sm" variant="danger" onClick={() => reject.mutate()} disabled={reject.isPending}>Reject proposal</Button>
          <FormStatus error={reject.error} />
        </div>
      )}
      {!canApprove && isOpen && <p className="text-xs text-muted">Owners and managers approve or reject proposals.</p>}
      {formOpen && draft?.draft && (
        <DraftSheet proposalId={p.id} result={draft} training={training} canApprove={canApprove} onClose={() => setFormOpen(false)}
          onApproved={(name) => onDone(`Approved ${name}. It is being checked, and goes live with its procedure only if the check passes.`)} />
      )}
    </div>
  );
}

/** What the Training draft proposes, in a few lines. */
function TrainingSummary({ t }: { t: TrainingProposal }) {
  return (
    <div className="rounded-lg border border-border p-3 text-xs space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={t.kind === 'improvement' ? 'blue' : 'purple'}>{t.kind === 'improvement' ? 'Improve an intent' : 'New intent'}</Badge>
        <span className="font-mono text-sm">{t.name}</span>
        {t.change && <span className="text-muted">closest match, score {t.change.score.toFixed(2)}</span>}
        {t.evidence.message_ids.length > 0 && <span className="text-muted ml-auto">evidence: {t.evidence.message_ids.length} turn{t.evidence.message_ids.length === 1 ? '' : 's'}</span>}
      </div>
      {t.goal && <p><span className="text-muted">Goal: </span>{t.goal}</p>}
      {t.flow.after && <p><span className="text-muted">Follows: </span><span className="font-mono">{t.flow.after}</span> (suggested as its next intent)</p>}
      {t.draft_intent_id && <p className="text-muted">Saved as a draft intent: try it in Playground under Training. Customers never meet a draft.</p>}
      {((t.evidence.rated?.good.length ?? 0) + (t.evidence.rated?.bad.length ?? 0)) > 0 && (
        <p className="text-muted">Drafted from {t.evidence.rated!.good.length} good and {t.evidence.rated!.bad.length} bad rated replies to similar messages.</p>
      )}
      {t.change && (
        <div className="space-y-1">
          {t.change.add_phrasings.length > 0 && <p><span className="text-success">+ phrasings: </span>{t.change.add_phrasings.map((x) => `“${x}”`).join(', ')}</p>}
          {t.change.add_slots.length > 0 && <p><span className="text-success">+ slots: </span><span className="font-mono">{t.change.add_slots.map((s) => s.name).join(', ')}</span></p>}
        </div>
      )}
      {t.procedure && (
        <div>
          <p className="text-muted mb-1">Procedure</p>
          <ol className="list-decimal pl-5 space-y-1">{t.procedure.steps.map((s, i) => <li key={i}><StepSummary step={s} /></li>)}</ol>
        </div>
      )}
      {t.response_template && <p><span className="text-muted">Answer template: </span><span className="font-mono">{t.response_template}</span></p>}
    </div>
  );
}

function DraftSummary({ draft }: { draft: DraftResult }) {
  const errors = draft.checks.filter((c: IntentCheck) => c.level === 'error').length;
  const warnings = draft.checks.filter((c: IntentCheck) => c.level === 'warning').length;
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

function DraftSheet({ proposalId, result, training, canApprove, onClose, onApproved }: {
  proposalId: string; result: DraftResult; training: TrainingProposal | null; canApprove: boolean; onClose: () => void; onApproved: (name: string) => void;
}) {
  const qc = useQueryClient();
  const intentCatalog = useQuery({ queryKey: ['intent-catalog'], queryFn: ({ signal }) => intentsApi.list(signal) });
  const tools = useQuery({ queryKey: ['tool-specs'], queryFn: () => intentsApi.tools(), staleTime: 300_000 });
  const stepTools = useQuery({ queryKey: ['tools'], queryFn: memoryCatalog.tools, staleTime: 300_000 });
  const models = useQuery({ queryKey: ['pg-models'], queryFn: () => playground.models(), staleTime: 300_000 });
  const d = result.draft!;
  const rows = intentCatalog.data?.data ?? [];
  const target = training?.kind === 'improvement' ? rows.find((r) => r.name === training.target_intent) ?? null : null;
  const [steps, setSteps] = useState<ProcedureStep[]>(() => training?.procedure?.steps.map((s) => ({ ...blankStep(), ...s })) ?? []);
  const [editSteps, setEditSteps] = useState(false);
  const [learned, setLearned] = useState('');
  const procedure = useMemo<ProcedureInput | null>(() => (training?.procedure
    ? { intent: training.procedure.intent, goal: training.procedure.goal, preconditions: training.procedure.preconditions ?? [], steps: steps.map((s, i) => ({ ...s, no: i + 1 })) }
    : null), [training, steps]);
  const learnedAs = useMutation({
    mutationFn: () => review.learnedAs(proposalId, d, procedure),
    onSuccess: (r) => setLearned(r.text),
  });
  const seed = useMemo<IntentDraftSeed | null>(() => {
    if (training?.kind === 'improvement' && !target) return null;
    const form = target && training ? formForImprovement(target, training) : formFromDraft(d);
    return {
      form,
      checks: target ? [] : result.checks,
      generated: target ? ['examples', 'slots'] : result.drafted_by === 'model' ? Object.keys(d).filter((k) => { const v = d[k]; return v != null && v !== '' && !(Array.isArray(v) && !v.length); }) : [],
      submit: {
        label: target ? 'Approve improvement' : 'Approve intent',
        run: (f) => api(`/learning/proposals/${encodeURIComponent(proposalId)}/approve`, {
          method: 'POST',
          body: procedure
            ? { ...f, procedure, learned_as: learned.trim() || null, knowledge_needed: d.knowledge_needed ?? [] }
            : { ...f, procedure_steps: d.procedure_steps ?? [], knowledge_needed: d.knowledge_needed ?? [], learned_as: learned.trim() || null },
        }),
      },
    };
  }, [d, result, proposalId, training, target, procedure, learned]);
  const names = rows.map((r) => r.name);
  const scopes = [...new Set(rows.map((r) => r.scope).filter(Boolean) as string[])];
  const modelNames = (models.data?.models ?? []).map((m) => m.name);
  const setStep = (i: number, patch: Partial<ProcedureStep>) => setSteps((all) => all.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const move = (i: number, dir: -1 | 1) => setSteps((all) => { const next = [...all]; const [s] = next.splice(i, 1); next.splice(i + dir, 0, s); return next; });

  return (
    <Sheet open wide onClose={onClose} title={target ? `Improve ${target.name}` : 'Customize the proposal'}
      description="Check every tab, the procedure and what the agent says it learned. Approving checks it first: it goes live only if the check passes, and a failed check changes nothing customers see.">
      <div className="space-y-3 mb-3">
        {procedure && (
          <section className="rounded-lg border border-border p-3 text-xs space-y-2" aria-label="Procedure">
            <div className="flex items-center gap-2">
              <p className="font-medium">Procedure <span className="text-muted font-normal">· saved as a draft in Memory › Procedures; activate it there</span></p>
              {canApprove && <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setEditSteps((v) => !v)}>{editSteps ? 'Done editing' : 'Edit steps'}</Button>}
            </div>
            {procedure.goal && <p><span className="text-muted">Goal: </span>{procedure.goal}</p>}
            {editSteps ? (
              <div className="space-y-2">
                {steps.map((s, i) => (
                  <StepEditor key={i} index={i} step={s} count={steps.length} tools={stepTools.data?.tools ?? []} intents={names}
                    errors={{}} canEdit={canApprove} onChange={(patch) => setStep(i, patch)} onMove={(dir) => move(i, dir)}
                    onRemove={() => setSteps((all) => all.filter((_, j) => j !== i))} />
                ))}
                <Button size="sm" variant="secondary" onClick={() => setSteps((all) => [...all, blankStep()])} disabled={steps.length >= 30}>Add step</Button>
              </div>
            ) : (
              <ol className="list-decimal pl-5 space-y-1">{steps.map((s, i) => <li key={i}><StepSummary step={s} /></li>)}</ol>
            )}
          </section>
        )}
        {!procedure && Array.isArray(d.procedure_steps) && d.procedure_steps.length > 0 && (
          <div className="rounded-lg border border-border p-3 text-xs">
            <p className="font-medium mb-1">Suggested procedure (saved as a draft in Memory on approval)</p>
            <ol className="list-decimal pl-5 space-y-0.5 text-muted">{(d.procedure_steps as Array<{ instruction: string; tool: string | null }>).map((s, i) => <li key={i}>{s.instruction}{s.tool && <span className="font-mono text-info"> · {s.tool}</span>}</li>)}</ol>
          </div>
        )}
        <section className="rounded-lg border border-border p-3 space-y-2" aria-label="Learned as">
          <div className="flex items-center gap-2">
            <p className="text-xs font-medium">Learned as <span className="text-muted font-normal">· the agent restates what it will learn, so you can check it understood</span></p>
            <Button size="sm" variant="secondary" className="ml-auto" onClick={() => learnedAs.mutate()} disabled={learnedAs.isPending || !canApprove}>
              <MessageSquareQuote size={13} /> {learnedAs.isPending ? 'Writing…' : learned ? 'Write again' : 'Ask the agent'}
            </Button>
          </div>
          <label htmlFor="learned-as" className="sr-only">Learned as</label>
          <Textarea id="learned-as" rows={3} maxLength={1200} value={learned} disabled={!canApprove} onChange={(e) => setLearned(e.target.value)}
            placeholder="When a customer asks to move a delivery, I need the order number and the new date, check the slot, then confirm…" />
          {learnedAs.data?.drafted_by === 'baseline' && <p className="text-[11px] text-muted">The model did not answer: this is a plain restatement of the form and steps.</p>}
          <FormStatus error={learnedAs.error} />
        </section>
      </div>
      {training?.kind === 'improvement' && !target ? (
        intentCatalog.isLoading ? <Loading rows={3} /> : <p className="text-sm text-danger">{training.target_intent} is no longer in the catalog. Draft the proposal again.</p>
      ) : seed && (
        <div className="h-[70vh] rounded-lg border border-border overflow-hidden">
          <IntentForm key={target?.id ?? 'new'} row={null} seed={seed} tools={tools.data?.tools ?? []} intentNames={names} scopes={scopes} models={modelNames}
            canEdit={canApprove} canRestore={false}
            onSaved={() => { void qc.invalidateQueries({ queryKey: ['intent-catalog'] }); onApproved(target?.name ?? d.name); onClose(); }}
            onDeleted={onClose} />
        </div>
      )}
    </Sheet>
  );
}
