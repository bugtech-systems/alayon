import { cn } from '@/lib/cn';

export function fmtClock(ts: number | string | null | undefined) {
  if (ts == null) return '';
  const d = new Date(Number(ts));
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** One chat message. `in` is the customer (right), `out` is the agent (left). */
export function Bubble({
  direction, text, at, children, selected, onSelect, footer,
}: {
  direction: 'in' | 'out';
  text: string;
  at?: number | string | null;
  /** Actions shown under an agent reply (ratings, feedback). */
  children?: React.ReactNode;
  selected?: boolean;
  onSelect?: () => void;
  footer?: React.ReactNode;
}) {
  const mine = direction === 'in';
  return (
    <div className={cn('flex flex-col gap-1 max-w-[85%] sm:max-w-[75%]', mine ? 'self-end items-end msg-in' : 'self-start items-start msg-out')}>
      <div
        className={cn(
          'rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-wrap break-words',
          mine ? 'bg-brand-500/20 border border-brand-500/30 rounded-br-md' : 'bg-surface-2 border border-border rounded-bl-md',
          onSelect && 'cursor-pointer hover:border-border-2',
          selected && 'ring-brand-soft border-brand-400/60',
        )}
        onClick={onSelect}
        onKeyDown={onSelect ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(); } } : undefined}
        role={onSelect ? 'button' : undefined}
        tabIndex={onSelect ? 0 : undefined}
        aria-pressed={onSelect ? Boolean(selected) : undefined}
      >
        {text}
      </div>
      <div className="flex items-center gap-2 px-1 text-[11px] text-muted-2">
        {at != null && <time>{fmtClock(at)}</time>}
        {footer}
      </div>
      {children}
    </div>
  );
}
