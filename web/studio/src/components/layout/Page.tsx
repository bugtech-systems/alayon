'use client';
import { cn } from '@/lib/cn';

export function Page({
  children,
  className,
  fill = false,
}: {
  children: React.ReactNode;
  className?: string;
  /** When true, the page fills its parent (used by split-pane views). */
  fill?: boolean;
}) {
  return (
    <div
      className={cn(
        fill
          ? 'flex-1 min-h-0 flex flex-col min-w-0'
          : 'flex-1 min-w-0 w-full',
        !fill && 'mx-auto w-full max-w-7xl px-3 sm:px-6 lg:px-8 py-4 sm:py-6',
        className,
      )}
    >
      {children}
    </div>
  );
}

/** Section header used inside a Page. */
export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string;
  actions?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 mb-4 sm:mb-5">
      <div className="min-w-0">
        {/* The app bar already shows the screen name; the heading stays for screen readers. */}
        <h2 className="sr-only">{title}</h2>
        {description && (
          <p className="text-sm text-muted max-w-2xl">{description}</p>
        )}
      </div>
      {actions && <div className="flex flex-wrap gap-2 shrink-0">{actions}</div>}
    </div>
  );
}