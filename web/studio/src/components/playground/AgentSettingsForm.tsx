'use client';
// The agent profile (docs/studio-v2-design.md §9): who the agent is and seven plain choices
// for how it talks and understands. Saving writes the numbers each choice stands for; they
// stay readable under Advanced. Preview writes one stored reply again with the unsaved profile.
// Saves to PATCH /settings for the open store.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Eye, RotateCcw, Save } from 'lucide-react';
import { settingsApi, settingsRow, type AgentProfile, type AgentSettings, type ProfilePreview } from '@/lib/api/studio';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Field } from '@/components/ui/Field';
import { Input, Textarea } from '@/components/ui/Input';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';
import { cn } from '@/lib/cn';
import { duration } from '@/lib/format';

type Choice<K extends keyof AgentProfile> = { key: K; label: string; hint: string; options: { value: AgentProfile[K]; label: string; help: string }[] };

const CHOICES = [
  { key: 'tone', label: 'Tone', hint: 'How the agent sounds.', options: [
    { value: 'warm', label: 'Warm', help: 'Friendly, with "po" for Tagalog speakers.' },
    { value: 'neutral', label: 'Neutral', help: 'Plain and to the point.' },
    { value: 'formal', label: 'Formal', help: 'Full sentences, "po" and "opo", no slang.' },
  ] },
  { key: 'language', label: 'Language style', hint: 'Which language replies are in.', options: [
    { value: 'match', label: 'Match customer', help: 'English, Filipino or Taglish, as the customer writes.' },
    { value: 'taglish', label: 'Taglish', help: 'Natural Filipino-English.' },
    { value: 'filipino', label: 'Filipino', help: 'Filipino only.' },
    { value: 'english', label: 'English', help: 'English only.' },
  ] },
  { key: 'length', label: 'Reply length', hint: 'Longest reply: 240, 480 or 900 characters.', options: [
    { value: 'short', label: 'Short', help: 'One or two sentences.' },
    { value: 'medium', label: 'Medium', help: 'Up to four sentences.' },
    { value: 'detailed', label: 'Detailed', help: 'Explains fully when it helps.' },
  ] },
  { key: 'creativity', label: 'Creativity', hint: 'How much the wording varies (reply only, never the facts).', options: [
    { value: 'precise', label: 'Precise', help: 'The same wording every time.' },
    { value: 'balanced', label: 'Balanced', help: 'Some variety.' },
    { value: 'expressive', label: 'Expressive', help: 'More varied, livelier wording.' },
  ] },
  { key: 'understanding', label: 'Understanding', hint: 'How sure the agent must be before it acts.', options: [
    { value: 'strict', label: 'Strict', help: 'Acts only when clearly sure; asks more often.' },
    { value: 'balanced', label: 'Balanced', help: 'The usual setting.' },
    { value: 'exploratory', label: 'Exploratory', help: 'Tries its best guess more often.' },
  ] },
  { key: 'when_unsure', label: 'When unsure', hint: 'What the agent does when it cannot tell what the customer wants.', options: [
    { value: 'handoff', label: 'Hand off', help: 'Passes the chat to the store team.' },
    { value: 'ask', label: 'Ask', help: 'Asks one short question about what they need.' },
    { value: 'fallback', label: 'Fallback text', help: 'Sends the text below, as written.' },
  ] },
] as const satisfies readonly Choice<keyof AgentProfile>[];

const DEFAULT_PROFILE: AgentProfile = {
  name: '', role: '', tone: 'warm', language: 'match', length: 'medium',
  creativity: 'balanced', understanding: 'balanced', when_unsure: 'handoff', notes: '',
};

/** What each choice sets, mirrored from api langchain/agentProfile.js for the Advanced view. */
const NUMBERS = {
  length: { short: 240, medium: 480, detailed: 900 },
  creativity: { precise: 0, balanced: 0.3, expressive: 0.7 },
  understanding: {
    strict: { confidence: 0.55, gap: 0.08, score: 0.4 },
    balanced: { confidence: 0.35, gap: 0.04, score: 0.3 },
    exploratory: { confidence: 0.25, gap: 0.02, score: 0.22 },
  },
} as const;

type Form = { profile: AgentProfile; fallback_message: string; handoff_guidance: string };

const toForm = (s: Partial<AgentSettings>): Form => ({
  profile: { ...DEFAULT_PROFILE, ...(s.profile ?? {}) },
  fallback_message: s.fallback_message ?? '',
  handoff_guidance: s.handoff_guidance ?? '',
});

export function useAgentSettings() {
  return useQuery({ queryKey: ['agent-settings'], queryFn: () => settingsApi.get().then(settingsRow) });
}

function ChoiceGroup<K extends keyof AgentProfile>({ choice, value, disabled, onChange }: {
  choice: Choice<K>; value: AgentProfile[K]; disabled: boolean; onChange: (v: AgentProfile[K]) => void;
}) {
  const current = choice.options.find((o) => o.value === value);
  return (
    <fieldset className="space-y-1.5" disabled={disabled}>
      <legend className="text-xs font-medium text-muted">{choice.label}</legend>
      <div role="radiogroup" aria-label={choice.label} className="flex flex-wrap gap-1 rounded-lg border border-border bg-surface-2/60 p-1">
        {choice.options.map((o) => (
          <button key={String(o.value)} type="button" role="radio" aria-checked={o.value === value}
            onClick={() => onChange(o.value)}
            className={cn('flex-1 min-w-[4.5rem] rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors disabled:opacity-50',
              o.value === value ? 'bg-brand-500/20 text-foreground ring-1 ring-brand-400/60' : 'text-muted hover:text-foreground hover:bg-surface-3')}>
            {o.label}
          </button>
        ))}
      </div>
      <p className="text-[11px] text-muted-2">{current?.help ?? choice.hint}</p>
    </fieldset>
  );
}

function PreviewPane({ preview }: { preview: ProfilePreview }) {
  return (
    <div className="rounded-lg border border-border bg-surface-2/50 p-3 space-y-2 text-sm" aria-live="polite">
      {preview.customer_text && <p className="text-xs text-muted">Customer: <span className="text-foreground">{preview.customer_text}</span></p>}
      <div className="grid gap-2 sm:grid-cols-2">
        <div>
          <p className="text-[11px] uppercase tracking-wide text-muted-2 mb-1">Saved settings</p>
          <p className="whitespace-pre-wrap">{preview.original}</p>
        </div>
        <div>
          <p className="text-[11px] uppercase tracking-wide text-brand-300 mb-1">With these changes</p>
          <p className="whitespace-pre-wrap">{preview.preview || <span className="text-muted">No reply came back.</span>}</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
        <span className="tnum">{duration(preview.ms)}</span>
        {preview.flags.map((f) => <Badge key={f} tone="yellow">{f.replace(/_/g, ' ')}</Badge>)}
        <span>Same facts and tool results as the stored reply; nothing was saved or sent.</span>
      </div>
    </div>
  );
}

export function AgentSettingsForm({ canEdit, onSaved }: { canEdit: boolean; onSaved?: () => void }) {
  const qc = useQueryClient();
  const q = useAgentSettings();
  // Unsaved edits; null means "show what the server has".
  const [draft, setDraft] = useState<Form | null>(null);
  const [saved, setSaved] = useState(false);
  const form = draft ?? (q.data ? toForm(q.data) : null);

  const save = useMutation({
    mutationFn: (f: Form) => settingsApi.patch({ profile: f.profile, fallback_message: f.fallback_message, handoff_guidance: f.handoff_guidance }),
    onSuccess: async () => {
      setSaved(true);
      setDraft(null);
      await qc.invalidateQueries({ queryKey: ['agent-settings'] });
      onSaved?.();
    },
  });
  const preview = useMutation({ mutationFn: (p: AgentProfile) => settingsApi.preview(p) });

  if (q.isLoading || (!form && !q.isError)) return <Loading rows={4} />;
  if (q.isError || !form) return <LoadError what="the agent settings" error={q.error} onRetry={() => q.refetch()} className="p-0" />;

  const p = form.profile;
  const setProfile = <K extends keyof AgentProfile>(k: K, v: AgentProfile[K]) => { setSaved(false); setDraft({ ...form, profile: { ...p, [k]: v } }); };
  const setText = (k: 'fallback_message' | 'handoff_guidance', v: string) => { setSaved(false); setDraft({ ...form, [k]: v }); };
  const dis = !canEdit || save.isPending;
  const u = NUMBERS.understanding[p.understanding];

  return (
    <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); save.mutate(form); }}>
      {!canEdit && <p className="text-xs text-muted">Only owners and managers can change these. You can still read them.</p>}
      {q.data?.profile_inferred && (
        <p className="text-xs text-muted">Not saved yet: these choices were read from the store&apos;s current settings. Saving keeps any custom style text under Extra instructions.</p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-3">
        <Field label="Agent name" hint="How the agent calls itself.">
          {(fp) => <Input {...fp} value={p.name} maxLength={60} disabled={dis} onChange={(e) => setProfile('name', e.target.value)} placeholder="Kusina" />}
        </Field>
        <Field label="Role" hint="One line: what it does for the store.">
          {(fp) => <Input {...fp} value={p.role} maxLength={120} disabled={dis} onChange={(e) => setProfile('role', e.target.value)} placeholder="the order assistant of Demo Kitchen" />}
        </Field>
      </div>

      <div className="grid grid-cols-1 gap-y-4">
        {CHOICES.map((c) => (
          <ChoiceGroup key={c.key} choice={c as Choice<typeof c.key>} value={p[c.key]} disabled={dis}
            onChange={(v) => setProfile(c.key, v)} />
        ))}
      </div>

      {p.when_unsure === 'fallback' && (
        <Field label="Fallback text" hint="Sent as written when the agent is unsure.">
          {(fp) => <Textarea {...fp} rows={2} value={form.fallback_message} disabled={dis} onChange={(e) => setText('fallback_message', e.target.value)} placeholder="Pasensya na po, hindi ko po nakuha. Babalikan po kayo ng aming staff." />}
        </Field>
      )}
      <Field label="Hand-off to staff" hint="When the agent should pass the chat to a person.">
        {(fp) => <Textarea {...fp} rows={2} value={form.handoff_guidance} disabled={dis} onChange={(e) => setText('handoff_guidance', e.target.value)} placeholder="Complaints, refunds and anything about payment problems." />}
      </Field>
      <Field label="Extra instructions (optional)" hint="Added after the tone and language, e.g. what never to promise.">
        {(fp) => <Textarea {...fp} rows={2} value={p.notes} maxLength={1000} disabled={dis} onChange={(e) => setProfile('notes', e.target.value)} placeholder="Never promise same-day delivery after 5 PM." />}
      </Field>

      <details className="rounded-lg border border-border px-3 py-2 text-xs">
        <summary className="cursor-pointer text-muted">Advanced: the numbers these choices set</summary>
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 tnum">
          <dt className="text-muted">Temperature (reply)</dt><dd>{NUMBERS.creativity[p.creativity]}</dd>
          <dt className="text-muted">Longest reply</dt><dd>{NUMBERS.length[p.length]} characters</dd>
          <dt className="text-muted">Confidence to act</dt><dd>{u.confidence}</dd>
          <dt className="text-muted">Ambiguity gap</dt><dd>{u.gap}</dd>
          <dt className="text-muted">Memory match score</dt><dd>{u.score}</dd>
        </dl>
      </details>

      {canEdit && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" disabled={save.isPending}><Save size={14} /> {save.isPending ? 'Saving…' : 'Save'}</Button>
            <Button type="button" variant="secondary" disabled={preview.isPending} onClick={() => preview.mutate(p)}>
              <Eye size={14} /> {preview.isPending ? 'Writing preview…' : 'Preview'}
            </Button>
            <Button type="button" variant="ghost" disabled={save.isPending} onClick={() => { setSaved(false); setDraft(null); preview.reset(); }}><RotateCcw size={14} /> Undo changes</Button>
            <FormStatus error={save.error} ok={saved ? 'Saved. The next reply uses these.' : null} fallback="Could not save the profile" />
          </div>
          <FormStatus error={preview.error} fallback="Could not write a preview" />
          {preview.data && <PreviewPane preview={preview.data} />}
        </div>
      )}
    </form>
  );
}
