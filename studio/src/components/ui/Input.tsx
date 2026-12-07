'use client';
import { cn } from '@/lib/cn';
import { InputHTMLAttributes, TextareaHTMLAttributes } from 'react';

const base =
  'w-full rounded-lg bg-surface-2 border border-border text-sm text-foreground ' +
  'placeholder:text-muted-2 transition ' +
  'focus:outline-none focus:border-brand-400 focus:ring-2 focus:ring-brand-500/25';

export function Input({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return <input className={cn(base, 'h-9 px-3', className)} {...rest} />;
}
export function Textarea({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className={cn(base, 'px-3 py-2', className)} {...rest} />;
}