'use client';
// The three states of every data view: Loading (skeleton) while the request runs,
// Empty when it returns nothing (see Empty.tsx), LoadError with Retry when it fails.
import { RotateCw } from 'lucide-react';
import { ApiError } from '@/lib/api/client';
import { cn } from '@/lib/cn';
import { Button } from './Button';

/** Skeleton rows while a request runs. */
export function Loading({ rows = 3, className, label = 'Loading' }: { rows?: number; className?: string; label?: string }) {
  return (
    <div role="status" aria-label={label} className={cn('space-y-2', className)}>
      {Array.from({ length: rows }, (_, i) => <div key={i} className={cn('skeleton', i === 0 ? 'h-9' : 'h-6')} />)}
    </div>
  );
}

/** The message of a failed request: the API's own words when it sent some. */
export function errorText(e: unknown, fallback = 'Something went wrong'): string {
  if (e instanceof ApiError || e instanceof Error) return e.message || fallback;
  return fallback;
}

/** A failed request: what could not load, why, and a Retry. */
export function LoadError({ what, error, onRetry, className }: { what: string; error?: unknown; onRetry?: () => void; className?: string }) {
  const why = error ? errorText(error, '') : '';
  return (
    <div role="alert" className={cn('flex flex-wrap items-center gap-x-3 gap-y-2 p-4 text-sm', className)}>
      <p className="text-danger">Could not load {what}.{why && <span className="text-muted"> {why}</span>}</p>
      {onRetry && <Button size="sm" variant="secondary" onClick={onRetry}><RotateCw size={13} /> Retry</Button>}
    </div>
  );
}

/** One line under a form: an error, or a short confirmation. */
export function FormStatus({ error, ok, fallback, className }: { error?: unknown; ok?: string | null; fallback?: string; className?: string }) {
  if (error) return <p role="alert" className={cn('text-xs text-danger', className)}>{typeof error === 'string' ? error : errorText(error, fallback)}</p>;
  if (ok) return <p role="status" className={cn('text-xs text-success', className)}>{ok}</p>;
  return null;
}
