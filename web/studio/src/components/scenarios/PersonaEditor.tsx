'use client';
// A persona plays the customer in a simulation: it answers the agent's questions
// from its slot answers, the same "slot: value" lines a customer could type.
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { scenariosApi, type Persona } from '@/lib/api/scenarios';
import { Button } from '@/components/ui/Button';
import { Field } from '@/components/ui/Field';
import { Input, Textarea } from '@/components/ui/Input';
import { Sheet } from '@/components/ui/Sheet';
import { FormStatus } from '@/components/ui/State';
import { parseLines, toLines } from './lines';

export function PersonaEditor({ persona, slotHints, onClose, onSaved }: {
  persona: Persona | 'new'; slotHints: string[]; onClose: () => void; onSaved: () => void;
}) {
  const cur = persona === 'new' ? null : persona;
  const [label, setLabel] = useState(cur?.label ?? '');
  const [contact, setContact] = useState(cur?.contact_number ?? '');
  const [answers, setAnswers] = useState(toLines(cur?.answers) || 'quantity: 2\nproduct: slim\nschedule: bukas');
  const parsed = parseLines(answers);
  const save = useMutation({
    mutationFn: () => {
      const body = { label: label.trim(), contact_number: contact.trim() || null, answers: parsed.values };
      return cur ? scenariosApi.updatePersona(cur.id, body) : scenariosApi.createPersona(body);
    },
    onSuccess: () => { onSaved(); onClose(); },
  });
  return (
    <Sheet open onClose={onClose} title={cur ? 'Edit persona' : 'New persona'}
      description="The simulated customer. It answers only from these details; anything else stops the run."
      footer={<>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button onClick={() => save.mutate()} disabled={!label.trim() || parsed.bad.length > 0 || save.isPending}>{cur ? 'Save persona' : 'Create persona'}</Button>
      </>}>
      <div className="space-y-4">
        <Field label="Name">{(a) => <Input {...a} value={label} maxLength={120} onChange={(e) => setLabel(e.target.value)} placeholder="Regular customer" />}</Field>
        <Field label="Phone number (optional)" hint="Use a POS customer's number to test with their history. Leave empty for a new customer.">
          {(a) => <Input {...a} value={contact} maxLength={32} inputMode="tel" onChange={(e) => setContact(e.target.value)} />}
        </Field>
        <Field label="Answers" hint={`One per line, like "quantity: 2".${slotHints.length ? ` Slots in this store: ${slotHints.slice(0, 12).join(', ')}.` : ''}`}
          error={parsed.bad.length ? `Not "slot: value": ${parsed.bad[0]}` : null}>
          {(a) => <Textarea {...a} rows={7} className="font-mono text-xs" value={answers} onChange={(e) => setAnswers(e.target.value)} />}
        </Field>
        <FormStatus error={save.error} />
      </div>
    </Sheet>
  );
}
