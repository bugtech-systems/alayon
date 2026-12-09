'use client';
// "Which did you mean?": shown when the agent was unsure (the classifier flagged the
// turn as ambiguous, or confidence fell below the intent's threshold). Choosing one
// re-runs the turn with that intent and sends the pick to Review.
import { GitFork } from 'lucide-react';
import type { Candidate } from '@/lib/api/turns';
import { Button } from '@/components/ui/Button';
import { ChatCard, human } from './Card';

export function ChoiceCard({ candidates, reason, busy, onPick }: {
  candidates: Candidate[]; reason: string; busy: boolean; onPick: (intent: string) => void;
}) {
  const top = candidates.slice(0, 3);
  if (top.length < 2) return null;
  return (
    <ChatCard icon={<GitFork size={15} />} title="Which did you mean?" label="Intent choice">
      <p className="text-muted">{reason} Pick the right one: the turn runs again with it, and the pick waits in Review.</p>
      <div className="flex flex-wrap gap-2">
        {top.map((c) => (
          <Button key={c.intent} size="sm" variant={c.picked ? 'secondary' : 'primary'} disabled={busy || c.picked}
            title={c.picked ? 'The agent already used this intent' : `Run again as ${c.intent}`} onClick={() => onPick(c.intent)}>
            {human(c.intent)} <span className="tnum opacity-70">{c.score.toFixed(2)}</span>{c.picked && <span className="opacity-70"> (used)</span>}
          </Button>
        ))}
      </div>
    </ChatCard>
  );
}
