'use client';
// How the store's agent talks: reply style, length, creativity, when it is unsure,
// and what it says when it cannot help. Used from the Playground ("Customize agent")
// and on the Settings page. Saves to PATCH /settings for the open store.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Save, RotateCcw } from 'lucide-react';
import { settingsApi, settingsRow, type AgentSettings } from '@/lib/api/studio';
import { ApiError } from '@/lib/api/client';
import { Button } from '@/components/ui/Button';
import { Field } from '@/components/ui/Field';
import { Input, Textarea } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';

export const STYLE_PRESETS: { key: string; label: string; text: string }[] = [
  { key: 'friendly', label: 'Friendly and short', text: 'Warm, friendly and short. One or two sentences. Use the customer\'s language (English, Tagalog or Taglish). No emojis unless the customer uses them.' },
  { key: 'formal', label: 'Polite and formal', text: 'Polite and professional. Use "po" and "opo" with Tagalog speakers. Full sentences, no slang.' },
  { key: 'brief', label: 'Very brief', text: 'As brief as possible: answer in one sentence and ask at most one question.' },
  { key: 'sales', label: 'Helpful seller', text: 'Friendly and helpful. When it fits, mention one related product or promo, never more than one per reply.' },
];

type Form = {
  response_style: string; temperature: string; max_response_length: string;
  confidence_threshold: string; ambiguity_gap: string; rag_examples: string;
  fallback_message: string; handoff_guidance: string;
};

const toForm = (s: Partial<AgentSettings>): Form => ({
  response_style: s.response_style ?? '',
  temperature: s.temperature == null ? '' : String(s.temperature),
  max_response_length: s.max_response_length == null ? '' : String(s.max_response_length),
  confidence_threshold: s.confidence_threshold == null ? '' : String(s.confidence_threshold),
  ambiguity_gap: s.ambiguity_gap == null ? '' : String(s.ambiguity_gap),
  rag_examples: s.rag_examples == null ? '' : String(s.rag_examples),
  fallback_message: s.fallback_message ?? '',
  handoff_guidance: s.handoff_guidance ?? '',
});

function numberIn(v: string, min: number, max: number, label: string): string | null {
  if (v.trim() === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return `${label} must be between ${min} and ${max}`;
  return null;
}

export function useAgentSettings() {
  return useQuery({ queryKey: ['agent-settings'], queryFn: () => settingsApi.get().then(settingsRow) });
}

export function AgentSettingsForm({ canEdit, onSaved, compact = false }: { canEdit: boolean; onSaved?: () => void; compact?: boolean }) {
  const qc = useQueryClient();
  const q = useAgentSettings();
  // Unsaved edits; null means "show what the server has".
  const [draft, setForm] = useState<Form | null>(null);
  const [saved, setSaved] = useState(false);
  const form = draft ?? (q.data ? toForm(q.data) : null);

  const errors = form ? {
    temperature: numberIn(form.temperature, 0, 1.5, 'Creativity'),
    max_response_length: numberIn(form.max_response_length, 40, 2000, 'Reply length'),
    confidence_threshold: numberIn(form.confidence_threshold, 0, 1, 'Confidence'),
    ambiguity_gap: numberIn(form.ambiguity_gap, 0, 1, 'Ambiguity gap'),
    rag_examples: numberIn(form.rag_examples, 0, 12, 'Examples'),
  } : {};
  const invalid = Object.values(errors).some(Boolean);

  const save = useMutation({
    mutationFn: async (f: Form) => {
      const num = (v: string) => (v.trim() === '' ? null : Number(v));
      await settingsApi.patch({
        response_style: f.response_style, fallback_message: f.fallback_message, handoff_guidance: f.handoff_guidance,
        temperature: num(f.temperature), max_response_length: num(f.max_response_length),
        confidence_threshold: num(f.confidence_threshold), ambiguity_gap: num(f.ambiguity_gap), rag_examples: num(f.rag_examples),
      });
    },
    onSuccess: async () => {
      setSaved(true);
      setForm(null);
      await qc.invalidateQueries({ queryKey: ['agent-settings'] });
      onSaved?.();
    },
  });

  if (q.isLoading || (!form && !q.isError)) return <div className="space-y-3"><div className="skeleton h-9" /><div className="skeleton h-24" /><div className="skeleton h-9" /></div>;
  if (q.isError || !form) {
    return (
      <div role="alert" className="text-sm text-danger space-y-2">
        <p>Could not load the agent settings.</p>
        <Button size="sm" variant="secondary" onClick={() => q.refetch()}>Retry</Button>
      </div>
    );
  }

  const set = <K extends keyof Form>(k: K, v: Form[K]) => { setSaved(false); setForm({ ...form, [k]: v }); };
  const dis = !canEdit || save.isPending;

  return (
    <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (!invalid) save.mutate(form); }}>
      {!canEdit && <p className="text-xs text-muted">Only owners and admins can change these. You can still read them.</p>}

      <Field label="Reply style" hint="Added to every reply prompt as the store's voice.">
        {(p) => (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="Style presets">
              {STYLE_PRESETS.map((s) => (
                <button key={s.key} type="button" disabled={dis} onClick={() => set('response_style', s.text)}
                  className="text-[11px] px-2 py-1 rounded-md border border-border bg-surface-2 hover:border-brand-400 disabled:opacity-50">
                  {s.label}
                </button>
              ))}
            </div>
            <Textarea {...p} rows={compact ? 3 : 4} value={form.response_style} disabled={dis} onChange={(e) => set('response_style', e.target.value)}
              placeholder="e.g. Warm and short. Reply in the customer's language." />
          </div>
        )}
      </Field>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Field label="Creativity (temperature)" hint="0 = same answer every time, 1 = more varied." error={errors.temperature}>
          {(p) => (
            <div className="flex items-center gap-2">
              <input type="range" min={0} max={1.5} step={0.05} aria-label="Creativity slider" disabled={dis}
                value={form.temperature === '' ? 0.3 : Number(form.temperature) || 0} onChange={(e) => set('temperature', e.target.value)} className="flex-1 accent-brand-500" />
              <Input {...p} inputMode="decimal" className="w-20" value={form.temperature} disabled={dis} onChange={(e) => set('temperature', e.target.value)} placeholder="0.3" />
            </div>
          )}
        </Field>
        <Field label="Longest reply (characters)" hint="Replies are trimmed to fit." error={errors.max_response_length}>
          {(p) => <Input {...p} inputMode="numeric" value={form.max_response_length} disabled={dis} onChange={(e) => set('max_response_length', e.target.value)} placeholder="400" />}
        </Field>
        <Field label="Confidence needed to act" hint="Below this the agent asks what the customer means." error={errors.confidence_threshold}>
          {(p) => <Input {...p} inputMode="decimal" value={form.confidence_threshold} disabled={dis} onChange={(e) => set('confidence_threshold', e.target.value)} placeholder="0.55" />}
        </Field>
        <Field label="Ambiguity gap" hint="If the top two intents are this close, it asks which one." error={errors.ambiguity_gap}>
          {(p) => <Input {...p} inputMode="decimal" value={form.ambiguity_gap} disabled={dis} onChange={(e) => set('ambiguity_gap', e.target.value)} placeholder="0.08" />}
        </Field>
        <Field label="Trained examples per reply" hint="How many approved replies guide each answer." error={errors.rag_examples}>
          {(p) => (
            <Select {...p} value={form.rag_examples} disabled={dis} onChange={(e) => set('rag_examples', e.target.value)}>
              <option value="">Default</option>
              {[0, 1, 2, 3, 4, 5, 6, 8].map((n) => <option key={n} value={String(n)}>{n}</option>)}
            </Select>
          )}
        </Field>
      </div>

      <Field label="When it cannot help" hint="Sent when no intent fits and nothing else applies.">
        {(p) => <Textarea {...p} rows={2} value={form.fallback_message} disabled={dis} onChange={(e) => set('fallback_message', e.target.value)} placeholder="Sorry, I didn't get that. A staff member will reply soon." />}
      </Field>
      <Field label="Hand-off to staff" hint="When the agent should pass the chat to a person.">
        {(p) => <Textarea {...p} rows={2} value={form.handoff_guidance} disabled={dis} onChange={(e) => set('handoff_guidance', e.target.value)} placeholder="Complaints, refunds and anything about payment problems." />}
      </Field>

      {save.isError && <p role="alert" className="text-xs text-danger">{save.error instanceof ApiError ? save.error.message : 'Could not save the settings'}</p>}
      {canEdit && (
        <div className="flex items-center gap-2">
          <Button type="submit" disabled={invalid || save.isPending}><Save size={14} /> {save.isPending ? 'Saving…' : 'Save'}</Button>
          <Button type="button" variant="ghost" disabled={save.isPending} onClick={() => { setSaved(false); setForm(null); }}><RotateCcw size={14} /> Undo changes</Button>
          {saved && <span role="status" className="text-xs text-success">Saved. The next reply uses these.</span>}
        </div>
      )}
    </form>
  );
}
