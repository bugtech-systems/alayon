'use client';
// Session context tab: what the agent remembers about this conversation.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { playground, type SessionRow } from '@/lib/api/turns';
import { ApiError } from '@/lib/api/client';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Empty } from '@/components/ui/Empty';
import { Kv, Section } from './PipelinePanel';
import { Loading, LoadError } from '@/components/ui/State';

export function SessionPanel({ sessionId, canEdit, version }: { sessionId: string | null; canEdit: boolean; version: number }) {
  const qc = useQueryClient();
  const key = ['pg-context', sessionId, version] as const;
  const ctx = useQuery({ queryKey: key, queryFn: () => playground.context(sessionId!), enabled: Boolean(sessionId) });
  const [error, setError] = useState<string | null>(null);

  const patch = useMutation({
    mutationFn: (p: Parameters<typeof playground.patchSession>[1]) => playground.patchSession(sessionId!, p),
    onSuccess: (r) => { setError(null); qc.setQueryData(key, (old: typeof ctx.data) => (old ? { ...old, session: r.session } : old)); },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'Could not save'),
  });

  if (!sessionId) return <Empty title="No session yet" description="Send a message to start one." />;
  if (ctx.isLoading) return <Loading className="p-4" rows={4} />;
  if (ctx.isError || !ctx.data) return <LoadError what="the session" error={ctx.error} onRetry={() => ctx.refetch()} />;

  const s: SessionRow = ctx.data.session;
  const lastOut = [...(ctx.data.messages || [])].reverse().find((m) => m.direction === 'out');
  const snapshot = lastOut?.meta?.customer_snapshot ?? null;
  const loop = lastOut?.meta?.loop;
  const pending = s.pending_action;

  return (
    <div className="p-4 space-y-5 text-sm">
      <Section title="Intents">
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <Badge className="font-mono">{s.prev_intent ?? '∅'}</Badge><span className="text-muted-2">→</span>
          <Badge tone="brand" className="font-mono">{s.current_intent ?? '∅'}</Badge><span className="text-muted-2">→</span>
          <Badge tone="purple" className="font-mono">{s.next_intent ?? '∅'}</Badge>
        </div>
        <Kv data={{ scope: s.current_scope, 'next scope': s.next_scope, awaiting: s.awaiting, turns: s.turn_count, 'last confidence': s.last_confidence, 'train mode': s.train_mode ?? 'store setting', language: loop?.language?.in }} />
      </Section>

      <Section title="Pending confirmation">
        {pending ? (
          <div className="rounded-lg border border-warning/30 bg-warning/10 p-2.5 space-y-1.5">
            <div className="text-xs"><span className="font-mono">{pending.tool}</span> for <span className="font-mono">{pending.intent}</span></div>
            {pending.summary && <p className="text-xs text-muted">{pending.summary}</p>}
            {pending.args && <Kv data={pending.args} />}
            {pending.expires_at && <p className="text-[11px] text-muted-2">Expires {new Date(Number(pending.expires_at)).toLocaleTimeString()}</p>}
            {canEdit && (
              <Button size="sm" variant="ghost" disabled={patch.isPending}
                onClick={() => patch.mutate({ awaiting: null, pending_action: null })}>Clear it</Button>
            )}
          </div>
        ) : <p className="text-xs text-muted">Nothing waiting for a yes.</p>}
      </Section>

      <Section title="Slots">
        <SlotEditor slots={s.slots || {}} canEdit={canEdit} busy={patch.isPending} onSave={(slots) => patch.mutate({ slots })} />
      </Section>

      <Section title="Customer (from the POS)">
        {snapshot ? <Kv data={snapshot as Record<string, unknown>} /> : <p className="text-xs text-muted">No customer matched this conversation&apos;s phone number.</p>}
        {s.contact_number && <p className="text-[11px] text-muted-2 mt-1 font-mono">contact {s.contact_number}</p>}
      </Section>

      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      {!canEdit && <p className="text-[11px] text-muted-2">Trainers and admins can edit the session state.</p>}
    </div>
  );
}

function SlotEditor({ slots, canEdit, busy, onSave }: {
  slots: Record<string, unknown>; canEdit: boolean; busy: boolean; onSave: (s: Record<string, unknown>) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [newKey, setNewKey] = useState('');
  const entries = Object.entries(slots);

  function commit(key: string, raw: string) {
    let value: unknown = raw;
    try { value = JSON.parse(raw); } catch { /* keep as text */ }
    onSave({ ...slots, [key]: value });
    setEditing(null);
  }

  return (
    <div className="space-y-1.5">
      {entries.length === 0 && <p className="text-xs text-muted">No slots gathered yet.</p>}
      {entries.map(([k, v]) => (
        <div key={k} className="flex items-center gap-2 text-xs">
          <span className="font-mono text-muted-2 w-32 truncate" title={k}>{k}</span>
          {editing === k ? (
            <form className="flex-1 flex gap-1" onSubmit={(e) => { e.preventDefault(); commit(k, draft); }}>
              <label htmlFor={`slot-${k}`} className="sr-only">Value of {k}</label>
              <Input id={`slot-${k}`} autoFocus className="h-7 text-xs font-mono" value={draft} onChange={(e) => setDraft(e.target.value)} />
              <Button size="sm" type="submit" disabled={busy}>Save</Button>
              <Button size="sm" type="button" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
            </form>
          ) : (
            <>
              <span className="font-mono flex-1 break-all">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</span>
              {canEdit && (
                <>
                  <button type="button" aria-label={`Edit ${k}`} className="text-muted hover:text-foreground"
                    onClick={() => { setEditing(k); setDraft(typeof v === 'string' ? v : JSON.stringify(v)); }}><Pencil size={12} /></button>
                  <button type="button" aria-label={`Remove ${k}`} className="text-muted hover:text-danger" disabled={busy}
                    onClick={() => { const next = { ...slots }; delete next[k]; onSave(next); }}><Trash2 size={12} /></button>
                </>
              )}
            </>
          )}
        </div>
      ))}
      {canEdit && (
        <form className="flex gap-1 pt-1" onSubmit={(e) => { e.preventDefault(); const k = newKey.trim(); if (k) { setEditing(k); setDraft(''); setNewKey(''); if (!(k in slots)) onSave({ ...slots, [k]: '' }); } }}>
          <label htmlFor="new-slot" className="sr-only">New slot name</label>
          <Input id="new-slot" className="h-7 text-xs font-mono" placeholder="slot name" value={newKey} onChange={(e) => setNewKey(e.target.value.replace(/[^a-z0-9_]/gi, '_'))} />
          <Button size="sm" variant="secondary" type="submit" disabled={!newKey.trim() || busy}><Plus size={12} /> Add</Button>
        </form>
      )}
    </div>
  );
}
