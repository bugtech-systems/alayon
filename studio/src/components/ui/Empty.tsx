'use client';
import { cn } from '@/lib/cn';

export function Empty({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center text-center gap-3 py-14 px-6',
        className,
      )}
    >
      {icon && (
        <div className="w-11 h-11 rounded-xl bg-surface-2 grid place-items-center text-muted">
          {icon}
        </div>
      )}
      <div className="space-y-1 max-w-sm">
        <div className="text-sm font-medium">{title}</div>
        {description && <div className="text-xs text-muted">{description}</div>}
      </div>
      {action}
    </div>
  );
}