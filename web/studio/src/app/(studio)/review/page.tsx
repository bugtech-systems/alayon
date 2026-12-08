'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Page, PageHeader } from '@/components/layout/Page';
import { Card } from '@/components/ui/Card';
import { api } from '@/lib/api/client';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can } from '@/lib/auth/roles';

type Proposal = {
  id: string;
  utterance: string;
  status: string;
  suggested_name: string | null;
  review_note?: string | null;
};
type Detail = { proposal: Proposal; cluster: Pick<Proposal, 'id' | 'utterance' | 'status'>[] };

const endpoint = '/learning/proposals';
const openStatuses = ['pending', 'ready', 'eval_failed'];
const field = 'w-full rounded border border-current/20 bg-transparent p-2 text-sm';
const button = 'rounded border border-current/20 px-3 py-2 text-sm disabled:opacity-50';

function Decision({ detail, onSaved }: { detail: Detail; onSaved: () => void }) {
  const { proposal, cluster } = detail;
  const [name, setName] = useState(proposal.suggested_name ?? '');
  const [examples, setExamples] = useState([...new Set(cluster.filter(({ status }) => openStatuses.includes(status))
    .map(({ utterance }) => utterance.replace(/\s+/g, ' ').slice(0, 500)))].slice(0, 50).join('\n'));
  const [note, setNote] = useState('');
  const lines = [...new Set(examples.split('\n').map((line) => line.trim()).filter(Boolean))];
  const valid = /^[a-z0-9_]{3,64}$/.test(name) && lines.length >= 2 && lines.length <= 50 && lines.every((line) => line.length <= 500);
  const decision = useMutation({
    mutationFn: (action: 'approve' | 'reject') => api(`${endpoint}/${encodeURIComponent(proposal.id)}/${action}`, {
      method: 'POST',
      body: action === 'approve' ? { name, examples: lines } : { note: note.trim() },
    }),
    onSuccess: onSaved,
  });

  return (
    <form className="space-y-3 border-t border-current/10 pt-3" onSubmit={(event) => {
      event.preventDefault();
      if (valid && !decision.isPending) decision.mutate('approve');
    }}>
      <label className="block text-sm">Intent name
        <input className={field} value={name} maxLength={64} onChange={(event) => setName(event.target.value)} />
      </label>
      <label className="block text-sm">Examples
        <textarea className={field} rows={5} value={examples} onChange={(event) => setExamples(event.target.value)} />
      </label>
      <p className="text-xs text-muted">Use 3–64 lowercase letters, digits, or underscores for the name. Enter 2–50 different examples, one per line, up to 500 characters each. Approval updates the intent if the name already exists.</p>
      <label className="block text-sm">Rejection note
        <textarea className={field} rows={2} maxLength={1000} value={note} onChange={(event) => setNote(event.target.value)} />
      </label>
      <div className="flex gap-2">
        <button className={button} disabled={!valid || decision.isPending}>Approve for training</button>
        <button className={button} type="button" disabled={decision.isPending} onClick={() => decision.mutate('reject')}>Reject proposal</button>
      </div>
      {decision.isPending && <p role="status">Saving decision…</p>}
      {decision.error && <p role="alert">{decision.error.message}</p>}
    </form>
  );
}

export default function ReviewPage() {
  const { session } = useAuth();
  const client = useQueryClient();
  const [status, setStatus] = useState('open');
  const [selected, setSelected] = useState('');
  const [saved, setSaved] = useState(false);
  const list = useQuery({
    queryKey: ['proposals', 'list', status],
    queryFn: ({ signal }) => api<{ rows: Proposal[] }>(`${endpoint}?${new URLSearchParams({ status })}`, { signal }),
  });
  const detail = useQuery({
    queryKey: ['proposals', 'detail', selected],
    queryFn: ({ signal }) => api<Detail>(`${endpoint}/${encodeURIComponent(selected)}`, { signal }),
    enabled: Boolean(selected),
  });
  const data = detail.data;
  const error = list.error || detail.error;

  return (
    <Page>
      <PageHeader title="Learning review" description="Review customer messages that could teach the agent a new intent or improve an existing one." />
      {saved && <p role="status" className="mb-3">Review decision submitted.</p>}
      {error && <p role="alert" className="mb-3">{error.message}</p>}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="space-y-3 p-4">
          <label className="block text-sm">Proposal status
            <select className={field} value={status} onChange={(event) => { setStatus(event.target.value); setSelected(''); setSaved(false); }}>
              <option value="open">Open for review</option><option value="">All proposals</option>
            </select>
          </label>
          {list.isPending && <p role="status">Loading proposals…</p>}
          {list.data?.rows.length === 0 && <p className="text-sm text-muted">No proposals match this filter.</p>}
          <ul className="space-y-2">{list.data?.rows.map((row) => (
            <li key={row.id}>
              <button className="block w-full rounded border border-current/10 p-2 text-left text-sm aria-pressed:border-brand-500"
                type="button" aria-pressed={row.id === selected} onClick={() => { setSelected(row.id); setSaved(false); }}>
                <span className="block break-words">{row.utterance}</span>
                <span className="text-xs text-muted">{row.status.replaceAll('_', ' ')}</span>
              </button>
            </li>
          ))}</ul>
        </Card>
        <Card className="space-y-3 p-4">
          <h2 className="font-semibold">Proposal details</h2>
          {!selected && <p className="text-sm text-muted">Select a proposal to inspect its examples.</p>}
          {selected && detail.isPending && <p role="status">Loading proposal…</p>}
          {data && <>
            <p className="break-words text-sm">{data.proposal.utterance}</p>
            <p className="text-sm text-muted">{data.proposal.status.replaceAll('_', ' ')}</p>
            {data.proposal.review_note && <p className="text-sm">{data.proposal.review_note}</p>}
            <h3 className="text-sm font-medium">Related messages</h3>
            <ul className="list-disc space-y-1 pl-5 text-sm">{data.cluster.map((row) => <li key={row.id}>{row.utterance}</li>)}</ul>
            {can(session?.user.role, 'review.approve') && openStatuses.includes(data.proposal.status) && (
              <Decision key={data.proposal.id} detail={data} onSaved={() => {
                setSaved(true);
                setSelected('');
                void client.invalidateQueries({ queryKey: ['proposals'] });
              }} />
            )}
          </>}
        </Card>
      </div>
    </Page>
  );
}
