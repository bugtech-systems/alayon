'use client';
import { useRef, useState } from 'react';
import { SendHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/Button';

/** Message box: Enter sends, Shift+Enter adds a line. */
export function Composer({
  onSend, disabled, placeholder = 'Type a message', quickReplies,
}: {
  onSend: (text: string) => void;
  disabled?: boolean;
  placeholder?: string;
  /** One-tap answers, such as Yes and No while the agent waits for a confirmation. */
  quickReplies?: { label: string; text: string }[];
}) {
  const [text, setText] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);

  function send(value = text) {
    const v = value.trim();
    if (!v || disabled) return;
    onSend(v);
    setText('');
    ref.current?.focus();
  }

  return (
    <div className="border-t border-border/80 p-3 space-y-2 glass">
      {quickReplies?.length ? (
        <div className="flex flex-wrap gap-2">
          {quickReplies.map((q) => (
            <Button key={q.label} size="sm" variant="secondary" disabled={disabled} onClick={() => send(q.text)}>{q.label}</Button>
          ))}
        </div>
      ) : null}
      <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); send(); }}>
        <label htmlFor="composer" className="sr-only">Message</label>
        <textarea
          id="composer"
          ref={ref}
          rows={1}
          value={text}
          maxLength={2000}
          placeholder={placeholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
          className="flex-1 resize-none max-h-40 min-h-10 rounded-xl bg-surface-2 border border-border px-3 py-2.5 text-sm placeholder:text-muted-2 focus:outline-none focus:border-brand-400 focus:ring-2 focus:ring-brand-500/25"
        />
        <Button type="submit" size="icon" className="h-10 w-10 rounded-xl" disabled={disabled || !text.trim()} aria-label="Send">
          <SendHorizontal size={16} />
        </Button>
      </form>
    </div>
  );
}
