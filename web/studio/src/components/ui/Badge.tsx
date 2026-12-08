import { cn } from '@/lib/cn';
import { HTMLAttributes } from 'react';

// Tones use the design tokens only, so a theme change reaches every badge.
const tones = {
  slate:  'bg-surface-2 text-muted border-border',
  brand:  'bg-brand-500/15 text-brand-200 border-brand-500/25',
  green:  'bg-success/15 text-success border-success/25',
  yellow: 'bg-warning/15 text-warning border-warning/25',
  red:    'bg-danger/15 text-danger border-danger/25',
  purple: 'bg-purple/15 text-purple border-purple/25',
  blue:   'bg-info/15 text-info border-info/25',
} as const;

export type BadgeTone = keyof typeof tones;

export function Badge({
  tone = 'slate', className, ...rest
}: HTMLAttributes<HTMLSpanElement> & { tone?: BadgeTone }) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-medium whitespace-nowrap',
        tones[tone], className
      )}
      {...rest}
    />
  );
}
