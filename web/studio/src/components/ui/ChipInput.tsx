'use client';
// A list of short values edited as chips: type and press Enter (or comma) to add,
// Backspace on an empty field or the chip's button to remove. Optional suggestions.
import { useId, useState } from 'react';
import { X } from 'lucide-react';
import { cn } from '@/lib/cn';

export function ChipInput({
  id, value, onChange, placeholder, suggestions = [], max = 20, className, ...aria
}: {
  id?: string;
  value: string[];
  onChange: (next: string[]) => void;
  placeholder?: string;
  suggestions?: string[];
  max?: number;
  className?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
}) {
  const [text, setText] = useState('');
  const listId = useId();
  const add = (raw: string) => {
    const v = raw.trim().replace(/,$/, '');
    if (!v || value.includes(v) || value.length >= max) return;
    onChange([...value, v]);
    setText('');
  };
  return (
    <div className={cn('rounded-lg bg-surface-2 border border-border px-2 py-1.5 flex flex-wrap gap-1.5 focus-within:border-brand-400 focus-within:ring-2 focus-within:ring-brand-500/25', className)}>
      {value.map((v) => (
        <span key={v} className="inline-flex items-center gap-1 h-6 pl-2 pr-1 rounded-md bg-surface-3 text-xs">
          <span className="font-mono">{v}</span>
          <button type="button" className="text-muted hover:text-foreground" aria-label={`Remove ${v}`} onClick={() => onChange(value.filter((x) => x !== v))}>
            <X size={12} />
          </button>
        </span>
      ))}
      <input
        id={id}
        className="flex-1 min-w-24 h-6 bg-transparent text-sm focus:outline-none placeholder:text-muted-2"
        value={text}
        placeholder={value.length ? undefined : placeholder}
        list={suggestions.length ? listId : undefined}
        onChange={(e) => (e.target.value.endsWith(',') ? add(e.target.value) : setText(e.target.value))}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); add(text); }
          else if (e.key === 'Backspace' && !text && value.length) onChange(value.slice(0, -1));
        }}
        onBlur={() => add(text)}
        {...aria}
      />
      {suggestions.length > 0 && (
        <datalist id={listId}>{suggestions.map((s) => <option key={s} value={s} />)}</datalist>
      )}
    </div>
  );
}
