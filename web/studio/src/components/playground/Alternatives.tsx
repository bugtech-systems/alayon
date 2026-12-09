'use client';
// "Show alternatives": the same turn written in other styles from the same facts, so a
// trainer can pick the best reply. A pick waits in Review as a preferred reply.
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Check, Shuffle } from 'lucide-react';
import { playground, type Alternative } from '@/lib/api/turns';
import { ApiError } from '@/lib/api/client';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { FormStatus } from '@/components/ui/State';
import { duration } from '@/lib/format';
import { cn } from '@/lib/cn';

const FLAG: Record<string, string> = { claims_write: 'claims an order was placed', staff_only_offer: 'offers a staff-only action', empty: 'empty', same_as_original: 'same as the original', unverified: 'has numbers not in the facts' };

export function Alternatives({ messageId, initial, initialPick, onPicked }: {
  messageId: string; initial?: Alternative[]; initialPick?: string | null; onPicked?: () => void;
}) {
  const [list, setList] = useState<Alternative[] | null>(initial?.length ? initial : null);
  const [picked, setPicked] = useState<string | null>(initialPick ?? null);
  const [since, setSince] = useState<number | null>(null);
  const load = useMutation({
    mutationFn: () => { setSince(Date.now()); return playground.alternatives(messageId, 2); },
    onSuccess: (r) => setList(r.alternatives),
  });
  const pick = useMutation({
    mutationFn: (id: string) => playground.pick(messageId, id),
    onSuccess: (_r, id) => { setPicked(id); onPicked?.(); },
  });

  if (!list) {
    return (
      <div className="space-y-1">
        <button type="button" disabled={load.isPending} onClick={() => load.mutate()}
          className="h-7 px-2 inline-flex items-center gap-1 rounded-md border border-transparent text-[11px] text-muted-2 hover:text-foreground hover:bg-surface-2 disabled:opacity-60">
          <Shuffle size={12} /> {load.isPending ? <Writing since={since} /> : 'Show alternatives'}
        </button>
        <FormStatus error={load.error instanceof ApiError ? load.error.message : load.error ? 'Could not write alternatives' : null} />
      </div>
    );
  }
  return (
    <section aria-label="Alternative replies" className="w-full space-y-2 animate-up-fast">
      <div className="flex items-center gap-2 text-[11px]">
        <b className="text-xs">Pick the best reply</b>
        <span className="text-muted-2">Same facts and tool results; only the wording differs.</span>
      </div>
      <div className="grid gap-2 md:grid-cols-3">
        {list.map((a) => {
          const isPick = picked === a.id;
          return (
            <article key={a.id} className={cn('rounded-lg border p-2.5 text-xs flex flex-col gap-2 bg-surface-2/60', isPick ? 'border-brand-400' : 'border-border')}>
              <header className="flex items-center gap-1.5">
                <span className="font-medium">{a.label}</span>
                {a.ms != null && <span className="ml-auto text-[10px] text-muted-2 tnum">{duration(a.ms)}</span>}
              </header>
              <p className="whitespace-pre-wrap leading-snug flex-1">{a.text || <i className="text-muted">No text</i>}</p>
              {a.flags.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {a.flags.map((f) => <Badge key={f} tone="red">{FLAG[f] ?? f}{f === 'unverified' && a.unverified?.length ? `: ${a.unverified.slice(0, 3).join(', ')}` : ''}</Badge>)}
                </div>
              )}
              <Button size="sm" variant={isPick ? 'primary' : 'secondary'} disabled={pick.isPending || isPick || !a.text || a.flags.length > 0}
                onClick={() => pick.mutate(a.id)}>
                {isPick ? <><Check size={12} /> Picked, waiting for review</> : 'Pick this one'}
              </Button>
            </article>
          );
        })}
      </div>
      <FormStatus error={pick.error instanceof ApiError ? pick.error.message : pick.error ? 'The pick was not saved' : null} />
    </section>
  );
}

function Writing({ since }: { since: number | null }) {
  return <span role="status">Writing 2 alternatives{since ? ' (about a minute on CPU)' : ''}…</span>;
}
