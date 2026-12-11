'use client';
// An action waiting for the customer's yes (a POS write, or a procedure's confirm step): what
// will happen, then Confirm, Change details or Cancel. Nothing runs until Confirm is sent.
import { ShieldCheck } from 'lucide-react';
import type { SessionRow } from '@/lib/api/turns';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { ChatCard, human } from './Card';

export const CONFIRM_REPLIES = { yes: 'Oo, tuloy po', no: 'Hindi na po' };

export function ConfirmCard({ action, busy, onSend }: {
  action: NonNullable<SessionRow['pending_action']>; busy: boolean; onSend: (text: string) => void;
}) {
  const args = Object.entries(action.args ?? {}).filter(([k, v]) => !k.endsWith('_id') && v != null && v !== '').slice(0, 8);
  return (
    <ChatCard icon={<ShieldCheck size={15} />} title="Check before the agent goes ahead" label="Confirmation"
      aside={action.tool ? <Badge tone="yellow" className="font-mono">{action.tool} · waits for yes</Badge> : null}>
      <p className="text-muted">The reply above says what will happen. Nothing runs until the customer says yes.</p>
      {args.length > 0 && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
          {args.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-muted-2">{human(k)}</dt>
              <dd className="font-mono break-all">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy} title={`Sends: ${CONFIRM_REPLIES.yes}`} onClick={() => onSend(CONFIRM_REPLIES.yes)}>Confirm</Button>
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => document.getElementById('composer')?.focus()}>Change details</Button>
        <Button size="sm" variant="ghost" disabled={busy} title={`Sends: ${CONFIRM_REPLIES.no}`} onClick={() => onSend(CONFIRM_REPLIES.no)}>Cancel</Button>
      </div>
    </ChatCard>
  );
}
