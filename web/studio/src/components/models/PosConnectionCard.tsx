'use client';
// The open store's link to the Alayon POS (api/src/routes/posConnection.js). The agent's tools call
// the POS as a staff account. A store in another business than the server's shared POS account
// needs its own "Alayon AI Assistant" account: an owner or admin enters their POS sign-in here once
// and the server creates it (the sign-in is used for the setup and then signed out, never stored).
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, PlugZap, XCircle } from 'lucide-react';
import { posConnectionApi, type PosConnection } from '@/lib/api/studio';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card, CardBody, CardTitle } from '@/components/ui/Card';
import { Field } from '@/components/ui/Field';
import { Input } from '@/components/ui/Input';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';

export function PosConnectionCard({ canEdit }: { canEdit: boolean }) {
  const q = useQuery({ queryKey: ['pos-connection'], queryFn: posConnectionApi.get, enabled: canEdit });
  return (
    <Card>
      <CardTitle title="Alayon POS connection" sub="The POS account this store's agent uses for its tools." />
      <CardBody>
        {!canEdit ? <p className="text-sm text-muted">Only owners and managers can see and change the POS connection.</p>
          : q.isLoading ? <Loading />
          : q.isError ? <LoadError what="the POS connection" error={q.error} onRetry={() => q.refetch()} className="p-0" />
          : q.data && <PosConnectionBody state={q.data} />}
      </CardBody>
    </Card>
  );
}

function PosConnectionBody({ state }: { state: PosConnection }) {
  const qc = useQueryClient();
  const [email, setEmail] = useState('');
  const [secret, setSecret] = useState('');
  const [open, setOpen] = useState(false);
  const connect = useMutation({
    mutationFn: () => posConnectionApi.connect(/^\d{4,8}$/.test(secret) ? { email, pin: secret } : { email, password: secret }),
    onSuccess: (data) => { qc.setQueryData(['pos-connection'], data); setSecret(''); setOpen(false); void qc.invalidateQueries({ queryKey: ['tool-audit'] }); },
  });

  if (!state.enabled) return <p className="text-sm text-muted">The POS is not configured on this server (POS_API_URL).</p>;
  const ok = state.check?.ok;
  const needsConnect = !ok;

  return (
    <div className="space-y-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {ok ? <CheckCircle2 className="h-4 w-4 text-success" aria-hidden /> : <XCircle className="h-4 w-4 text-danger" aria-hidden />}
        <span>{ok ? `Connected to ${state.check?.store?.name ?? 'the POS store'}` : 'The agent cannot open this store in the POS'}</span>
        <Badge tone={state.account === 'store' ? 'green' : 'slate'}>{state.account === 'store' ? 'store agent account' : 'shared server account'}</Badge>
      </div>
      {state.account === 'store' && state.agent_email && (
        <p className="text-xs text-muted">Signs in as <code className="px-1 rounded bg-surface-3">{state.agent_email}</code> (&quot;Alayon AI Assistant&quot; on the POS Staff page).</p>
      )}
      {!ok && state.check?.error && <p className="text-xs text-danger break-words">{state.check.error}</p>}
      {state.last_error && <p className="text-xs text-warning break-words">Last setup failed: {state.last_error}</p>}

      {(needsConnect || open) ? (
        <form className="space-y-3 border-t border-border pt-3" onSubmit={(e) => { e.preventDefault(); connect.mutate(); }}>
          <p className="text-xs text-muted">
            Sign in with this store&apos;s POS owner or admin account. The server creates a staff account named
            &quot;Alayon AI Assistant&quot; (role Admin) for the agent in this store and your other stores.
            Your sign-in is used once for the setup and is not stored.
          </p>
          <Field label="POS email">
            {(p) => <Input {...p} type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />}
          </Field>
          <Field label="Password or PIN">
            {(p) => <Input {...p} type="password" autoComplete="current-password" value={secret} onChange={(e) => setSecret(e.target.value)} required />}
          </Field>
          <div className="flex items-center gap-2">
            <Button type="submit" disabled={connect.isPending || !email || !secret}>
              <PlugZap className="h-4 w-4" aria-hidden /> {connect.isPending ? 'Connecting…' : 'Connect store'}
            </Button>
            {!needsConnect && <Button type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>}
          </div>
          <FormStatus error={connect.error} fallback="Could not connect the store" />
        </form>
      ) : (
        <Button type="button" variant="secondary" size="sm" onClick={() => setOpen(true)}>Set up the agent account again</Button>
      )}
      {connect.isSuccess && <FormStatus ok="The store's agent account is ready. Tools now sign in with it." />}
    </div>
  );
}
