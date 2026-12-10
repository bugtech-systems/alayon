// What approving a pick changed: new memory, quality moves, and the original reply's rating.
import type { SuggestionLearned } from '@/lib/api/turns';
import { Badge } from '@/components/ui/Badge';

/** What an approval changed: new memory, quality moves, and the original reply's rating. */
export function LearnedDiff({ l }: { l: SuggestionLearned }) {
  const weights = l.weights.filter((w) => w.changed && w.weight_before != null && w.weight_after != null && w.weight_before !== w.weight_after);
  return (
    <div role="status" className="rounded-lg border border-border bg-surface-2/60 p-2.5 text-[11px] space-y-1">
      <b className="text-xs">What the agent learned</b>
      {l.created.map((c) => (
        <p key={c.id} className="flex gap-1.5"><Badge tone="green">new {c.store}</Badge><span className="truncate" title={c.label}>{c.label}</span></p>
      ))}
      {l.quality.map((q) => (
        <p key={q.id} className="flex gap-1.5">
          <span className="text-muted-2 shrink-0">{q.store ?? 'memory'} quality</span>
          <span className="truncate min-w-0" title={q.label}>{q.label}</span>
          <span className="ml-auto tnum shrink-0">{q.quality_before.toFixed(2)} → <span className={q.quality_after > q.quality_before ? 'text-success' : 'text-danger'}>{q.quality_after.toFixed(2)}</span></span>
        </p>
      ))}
      {weights.map((w) => (
        <p key={w.id} className="flex gap-1.5">
          <span className="text-muted-2 shrink-0">{w.store === 'knowledge' ? 'fact' : w.store} weight</span>
          <span className="truncate min-w-0" title={w.label}>{w.label}</span>
          <span className="ml-auto tnum shrink-0">{w.weight_before!.toFixed(2)} → <span className={w.weight_after! > w.weight_before! ? 'text-success' : 'text-danger'}>{w.weight_after!.toFixed(2)}</span></span>
        </p>
      ))}
      {l.rated_original && <p className="text-muted">The original reply was rated {l.rated_original === 'up' ? 'good' : 'bad'}.</p>}
    </div>
  );
}
