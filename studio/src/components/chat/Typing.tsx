'use client';
import { useEffect, useState } from 'react';

/** "The agent is replying", with seconds elapsed: local models can take a while. */
export function Typing({ since, onStop }: { since: number; onStop?: () => void }) {
  const [now, setNow] = useState(since);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const s = Math.max(0, Math.floor((now - since) / 1000));
  return (
    <div className="self-start flex items-center gap-3 rounded-2xl rounded-bl-md bg-surface-2 border border-border px-3.5 py-2.5 text-xs text-muted" role="status" aria-live="polite">
      <span className="dot-typing flex gap-1" aria-hidden><span /><span /><span /></span>
      <span>Replying{s >= 3 ? ` · ${s}s` : ''}</span>
      {onStop && s >= 10 && (
        <button type="button" onClick={onStop} className="text-brand-300 hover:text-brand-200 underline-offset-2 hover:underline">Stop waiting</button>
      )}
    </div>
  );
}
