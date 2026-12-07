'use client';
import { useId, useRef } from 'react';
import { cn } from '@/lib/cn';

export type TabItem<K extends string> = { key: K; label: string; badge?: React.ReactNode };

/** Accessible tabs: arrow keys move between tabs, the panel is labelled by its tab. */
export function Tabs<K extends string>({
  tabs, value, onChange, children, className,
}: {
  tabs: TabItem<K>[];
  value: K;
  onChange: (key: K) => void;
  children: React.ReactNode;
  className?: string;
}) {
  const id = useId();
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  function onKey(e: React.KeyboardEvent, i: number) {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = tabs[(i + step + tabs.length) % tabs.length];
    onChange(next.key);
    refs.current[next.key]?.focus();
  }
  return (
    <div className={cn('flex flex-col min-h-0', className)}>
      <div role="tablist" className="flex gap-1 border-b border-border px-2 shrink-0">
        {tabs.map((t, i) => (
          <button
            key={t.key}
            ref={(el) => { refs.current[t.key] = el; }}
            role="tab"
            type="button"
            id={`${id}-tab-${t.key}`}
            aria-selected={value === t.key}
            aria-controls={`${id}-panel`}
            tabIndex={value === t.key ? 0 : -1}
            onClick={() => onChange(t.key)}
            onKeyDown={(e) => onKey(e, i)}
            className={cn(
              'h-10 px-3 text-xs font-medium border-b-2 -mb-px flex items-center gap-1.5',
              value === t.key ? 'border-brand-400 text-foreground' : 'border-transparent text-muted hover:text-foreground',
            )}
          >
            {t.label}{t.badge}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${value}`} className="flex-1 min-h-0 overflow-y-auto scroll-region">
        {children}
      </div>
    </div>
  );
}
