'use client';
import { cn } from '@/lib/cn';
import { ButtonHTMLAttributes } from 'react';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';
type Size = 'sm' | 'md' | 'lg' | 'icon';

export function Button({
  variant = 'primary', size = 'md', className, ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: Size }) {
  const base =
    'inline-flex items-center justify-center gap-2 rounded-lg font-medium transition-all ' +
    'disabled:opacity-50 disabled:cursor-not-allowed active:scale-[.98] select-none';

  const variants: Record<Variant, string> = {
    primary:
      'bg-gradient-to-b from-brand-400 to-brand-500 text-[#04222e] shadow-lg shadow-brand-500/20 ' +
      'hover:from-brand-300 hover:to-brand-400',
    secondary:
      'bg-surface-2 border border-border text-foreground hover:bg-surface-3 hover:border-border-2',
    ghost: 'text-muted hover:text-foreground hover:bg-surface-2',
    danger: 'bg-danger/90 text-[#2a0a0a] hover:bg-danger',
  };
  const sizes: Record<Size, string> = {
    sm: 'h-8 px-3 text-xs',
    md: 'h-9 px-4 text-sm',
    lg: 'h-11 px-5 text-sm',
    icon: 'h-9 w-9',
  };
  return <button className={cn(base, variants[variant], sizes[size], className)} {...rest} />;
}