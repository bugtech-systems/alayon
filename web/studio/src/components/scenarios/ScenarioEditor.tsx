'use client';
// A store scenario: what the customer says first, who plays the customer, and the goal
// the agent must reach. Simulations stop at the confirmation question, so a goal for a
// POS write is "asks to confirm, with these details".
import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { scenariosApi, turnText, type Persona, type ScenarioGoal, type StoreScenario } from '@/lib/api/scenarios';
import { AI_MODES, playground, type AiMode } from '@/lib/api/turns';
import { Button } from '@/components/ui/Button';
import { ChipInput } from '@/components/ui/ChipInput';
import { Field } from '@/components/ui/Field';
import { Input, Textarea } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Sheet } from '@/components/ui/Sheet';
import { FormStatus } from '@/components/ui/State';
import { parseLines, toLines } from './lines';

const MODES: AiMode[] = ['strict', 'open', 'training'];

export function ScenarioEditor({ scenario, personas, onClose, onSaved }: {
  scenario: StoreScenario | 'new'; personas: Persona[]; onClose: () => void; onSaved: () => void;
}) {
  const cur = scenario === 'new' ? null : scenario;
  const intents = useQuery({ queryKey: ['pg-intents'], queryFn: playground.intents, staleTime: 300_000 });
  const [title, setTitle] = useState(cur?.title ?? '');
  const [personaId, setPersonaId] = useState(cur?.persona_id ?? personas[0]?.id ?? '');
  const [turns, setTurns] = useState((cur?.turns ?? []).map(turnText).join('\n'));
  const [kind, setKind] = useState<'confirm' | 'intent'>(cur && !cur.goal.reach_awaiting ? 'intent' : 'confirm');
  const [intent, setIntent] = useState(cur?.goal.reach_intent ?? '');
  const [slots, setSlots] = useState(toLines(cur?.goal.with_slots));
  const [mentions, setMentions] = useState<string[]>(cur?.goal.reply_includes ?? []);
  const [maxTurns, setMaxTurns] = useState(String(cur?.goal.max_turns ?? 8));
  const [modes, setModes] = useState<AiMode[]>(cur?.modes ?? MODES);
  const parsedSlots = parseLines(slots);
  const scripted = turns.split('\n').map((t) => t.trim()).filter(Boolean);
  // Expectations on scripted turns are kept when the text is unchanged.
  const keep = new Map((cur?.turns ?? []).filter((t) => typeof t !== 'string').map((t) => [turnText(t), t]));

  const save = useMutation({
    mutationFn: () => {
      const goal: ScenarioGoal = {
        ...(kind === 'confirm' ? { reach_awaiting: 'confirmation' as const } : {}),
        ...(intent ? { reach_intent: intent } : {}),
        ...(Object.keys(parsedSlots.values).length ? { with_slots: parsedSlots.values } : {}),
        ...(mentions.length ? { reply_includes: mentions } : {}),
        max_turns: Math.min(12, Math.max(1, Number(maxTurns) || 8)),
      };
      const body = { title: title.trim(), persona_id: personaId || null, turns: scripted.map((t) => keep.get(t) ?? t), goal, modes };
      return cur ? scenariosApi.update(cur.id, body) : scenariosApi.create(body);
    },
    onSuccess: () => { onSaved(); onClose(); },
  });
  const invalid = !title.trim() || !scripted.length || (kind === 'intent' && !intent) || parsedSlots.bad.length > 0 || !modes.length;

  return (
    <Sheet open wide onClose={onClose} title={cur ? 'Edit scenario' : 'New scenario'}
      description="Scripted messages run first; then the persona answers what the agent asks. Nothing is written to the POS."
      footer={<>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button onClick={() => save.mutate()} disabled={invalid || save.isPending}>{cur ? 'Save scenario' : 'Create scenario'}</Button>
      </>}>
      <div className="space-y-4">
        <Field label="Title">{(a) => <Input {...a} value={title} maxLength={160} onChange={(e) => setTitle(e.target.value)} placeholder="Regular orders 2 slim for tomorrow" />}</Field>
        <Field label="Customer messages" hint="One message per line, sent in order before the persona takes over.">
          {(a) => <Textarea {...a} rows={3} value={turns} onChange={(e) => setTurns(e.target.value)} placeholder="Order po ng tubig" />}
        </Field>
        <Field label="Persona" hint={personas.length ? 'Answers the agent’s questions after the scripted messages.' : 'Create a persona first so the agent’s questions get answers.'}>
          {(a) => (
            <Select {...a} value={personaId} onChange={(e) => setPersonaId(e.target.value)}>
              <option value="">No persona (stop when the agent asks)</option>
              {personas.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </Select>
          )}
        </Field>

        <fieldset className="rounded-lg border border-border p-3 space-y-3">
          <legend className="px-1 text-xs font-medium text-muted">Goal</legend>
          <div className="flex flex-wrap gap-4 text-sm">
            <label className="flex items-center gap-2"><input type="radio" name="goal-kind" checked={kind === 'confirm'} onChange={() => setKind('confirm')} /> Agent asks to confirm</label>
            <label className="flex items-center gap-2"><input type="radio" name="goal-kind" checked={kind === 'intent'} onChange={() => setKind('intent')} /> Agent reaches an intent</label>
          </div>
          <Field label={kind === 'confirm' ? 'For intent (optional)' : 'Intent'}>
            {(a) => (
              <Select {...a} value={intent} onChange={(e) => setIntent(e.target.value)}>
                <option value="">{kind === 'confirm' ? 'Any intent' : 'Choose an intent…'}</option>
                {intents.data?.intents.map((i) => <option key={i.id} value={i.name}>{i.name}</option>)}
              </Select>
            )}
          </Field>
          <Field label="With details" hint='The agent must have these, one per line, like "quantity: 2".'
            error={parsedSlots.bad.length ? `Not "slot: value": ${parsedSlots.bad[0]}` : null}>
            {(a) => <Textarea {...a} rows={3} className="font-mono text-xs" value={slots} onChange={(e) => setSlots(e.target.value)} />}
          </Field>
          <Field label="Reply mentions (optional)" hint="Words or amounts the final reply must include. Press Enter to add.">
            {(a) => <ChipInput id={a.id} value={mentions} onChange={setMentions} max={8} placeholder="60" />}
          </Field>
          <Field label="Most turns" hint="The run stops here if the goal is not reached (1 to 12).">
            {(a) => <Input {...a} type="number" min={1} max={12} className="w-24" value={maxTurns} onChange={(e) => setMaxTurns(e.target.value)} />}
          </Field>
        </fieldset>

        <fieldset className="space-y-2">
          <legend className="text-xs font-medium text-muted">Run in</legend>
          <div className="flex flex-wrap gap-4 text-sm">
            {MODES.map((m) => (
              <label key={m} className="flex items-center gap-2" title={AI_MODES[m].help}>
                <input type="checkbox" checked={modes.includes(m)} onChange={(e) => setModes((o) => (e.target.checked ? [...o, m] : o.filter((x) => x !== m)))} />
                {AI_MODES[m].label}
              </label>
            ))}
          </div>
        </fieldset>
        <FormStatus error={save.error} />
      </div>
    </Sheet>
  );
}
