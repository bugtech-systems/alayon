// Headline figures: a label over a value, laid out in a responsive grid.
import { cn } from '@/lib/cn';

export function Stat({ label, value, hint, tone }: { label: string; value: React.ReactNode; hint?: string; tone?: 'good' | 'bad' }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] text-muted truncate">{label}</dt>
      <dd className={cn('text-xl font-semibold tabular-nums', tone === 'good' && 'text-success', tone === 'bad' && 'text-danger')}>{value}</dd>
      {hint && <dd className="text-[11px] text-muted-2">{hint}</dd>}
    </div>
  );
}

export function StatGrid({ children, className }: { children: React.ReactNode; className?: string }) {
  return <dl className={cn('grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-4', className)}>{children}</dl>;
}
