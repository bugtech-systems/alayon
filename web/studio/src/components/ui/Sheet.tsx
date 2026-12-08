'use client';
// A side sheet (dialog) for editors: focus moves into it, Escape closes it, and the
// page behind is inert while it is open. Full width on phones, a right panel from md.
import { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';
import { cn } from '@/lib/cn';
import { Button } from './Button';

export function Sheet({
  open, onClose, title, description, children, footer, wide = false,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  wide?: boolean;
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const before = document.activeElement as HTMLElement | null;
    const first = panel.current?.querySelector<HTMLElement>('input, textarea, select, button:not([data-close])');
    (first ?? panel.current)?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); before?.focus?.(); };
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div className="absolute inset-0 bg-black/50" aria-hidden onClick={onClose} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        aria-describedby={description ? `${id}-desc` : undefined}
        tabIndex={-1}
        className={cn(
          'relative h-full w-full bg-surface border-l border-border shadow-[var(--shadow-2)] flex flex-col outline-none',
          wide ? 'md:max-w-3xl' : 'md:max-w-xl',
        )}
      >
        <div className="flex items-start gap-3 px-5 py-4 border-b border-border">
          <div className="min-w-0 flex-1">
            <h2 id={`${id}-title`} className="text-sm font-semibold">{title}</h2>
            {description && <p id={`${id}-desc`} className="text-xs text-muted mt-1">{description}</p>}
          </div>
          <Button size="icon" variant="ghost" onClick={onClose} aria-label="Close" data-close><X size={16} /></Button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto scroll-region px-5 py-4">{children}</div>
        {footer && <div className="px-5 py-3 border-t border-border flex flex-wrap items-center justify-end gap-2">{footer}</div>}
      </div>
    </div>
  );
}
