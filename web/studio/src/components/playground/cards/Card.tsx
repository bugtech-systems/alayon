// The frame every chat card shares: it sits under the agent's reply, like the
// widgets a customer would see, with an icon and a short title.
import type { ReactNode } from 'react';
import { cn } from '@/lib/cn';

export function ChatCard({ icon, title, aside, children, className, label }: {
  icon: ReactNode; title: string; aside?: ReactNode; children: ReactNode; className?: string; label?: string;
}) {
  return (
    <section aria-label={label ?? title}
      className={cn('ml-9 max-w-xl rounded-xl border border-border bg-surface-2/70 p-3 text-xs space-y-2.5 animate-up-fast', className)}>
      <header className="flex flex-wrap items-center gap-2">
        <span className="text-brand-300" aria-hidden="true">{icon}</span>
        <h3 className="text-sm font-medium">{title}</h3>
        {aside && <div className="ml-auto flex items-center gap-1.5">{aside}</div>}
      </header>
      {children}
    </section>
  );
}

export const human = (name: string) => name.replaceAll('_', ' ');
