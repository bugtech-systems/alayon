'use client';
import { cn } from '@/lib/cn';
import { SelectHTMLAttributes } from 'react';

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={cn(
        'w-full h-9 px-3 rounded-lg bg-surface-2 border border-border text-sm text-foreground',
        'focus:outline-none focus:border-brand-400 focus:ring-2 focus:ring-brand-500/25',
        className
      )}
      {...rest}
    >
      {children}
    </select>
  );
}