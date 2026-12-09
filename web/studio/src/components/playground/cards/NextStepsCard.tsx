'use client';
// What is done and what is next for the conversation: a to-do list that matches
// what the agent waits for, plus a one-tap follow-up for the suggested next intent.
import { useQuery } from '@tanstack/react-query';
import { ListChecks } from 'lucide-react';
import { memory } from '@/lib/api/memory';
import type { Awaiting } from '@/lib/pipeline';
import { Button } from '@/components/ui/Button';
import { ChatCard, human } from './Card';

export function NextStepsCard({ intent, awaiting, requested, nextIntent, busy, onSend }: {
  intent: string | null; awaiting: Awaiting; requested: string[]; nextIntent: string | null; busy: boolean; onSend: (text: string) => void;
}) {
  // The first approved phrasing of the next intent is what the follow-up button sends.
  const phrasing = useQuery({
    queryKey: ['next-phrasing', nextIntent],
    queryFn: () => memory.phrasings({ intent: nextIntent!, active: true }),
    enabled: Boolean(nextIntent),
    staleTime: 300_000,
  });
  const followUp = phrasing.data?.rows.find((r) => !r.needs_review)?.text ?? null;
  const items: Array<{ done: boolean; text: string }> = [];
  if (intent) items.push({ done: true, text: `Intent: ${human(intent)}` });
  if (awaiting === 'confirmation') items.push({ done: false, text: 'Customer says yes or no' });
  if (awaiting === 'slots') {
    if (requested.length) requested.forEach((s) => items.push({ done: false, text: `Give ${human(s)}` }));
    else items.push({ done: false, text: 'Answer the question above' });
  }
  if (awaiting === 'handoff') items.push({ done: false, text: 'A staff member takes over' });
  if (awaiting === 'answer') items.push({ done: false, text: 'Answer the question above' });
  if (!items.length && !nextIntent) return null;

  return (
    <ChatCard icon={<ListChecks size={15} />} title="Next steps" label="Conversation checklist">
      <ul className="space-y-0.5">
        {items.map((i) => (
          <li key={i.text} className="flex gap-1.5">
            <span aria-hidden="true" className={i.done ? 'text-success' : 'text-muted-2'}>{i.done ? '✓' : '○'}</span>
            <span className={i.done ? 'text-muted' : ''}>{i.text}{i.done && <span className="sr-only"> (done)</span>}</span>
          </li>
        ))}
      </ul>
      {nextIntent && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted">Likely next: {human(nextIntent)}</span>
          {followUp
            ? <Button size="sm" variant="secondary" disabled={busy} title={`Sends: ${followUp}`} onClick={() => onSend(followUp)}>“{followUp}”</Button>
            : phrasing.isSuccess && <span className="text-muted-2">No approved phrasing yet for this intent.</span>}
        </div>
      )}
    </ChatCard>
  );
}
