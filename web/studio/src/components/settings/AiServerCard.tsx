'use client';
// The store's AI server: the Ollama-compatible URL its agent uses for chat, intent
// detection, replies and embeddings. Empty means the server default (OLLAMA_BASE_URL).
// "Test connection" asks the URL which models it serves before anything is saved.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, PlugZap, XCircle } from 'lucide-react';
import { aiEndpointApi, type AiEndpoint, type AiProbe } from '@/lib/api/studio';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card, CardBody, CardTitle } from '@/components/ui/Card';
import { Field } from '@/components/ui/Field';
import { Input } from '@/components/ui/Input';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';


export function AiServerCard({ canEdit }: { canEdit: boolean }) {
  const current = useQuery({ queryKey: ['ai-endpoint'], queryFn: aiEndpointApi.get, enabled: canEdit });
  return (
    <Card>
      <CardTitle title="AI server" />
      <CardBody>
        {!canEdit ? <p className="text-sm text-muted">Only owners and managers can see and change the AI server.</p>
          : current.isLoading ? <Loading />
          : current.isError ? <LoadError what="the AI server setting" error={current.error} onRetry={() => current.refetch()} className="p-0" />
          : current.data && <AiServerForm key={current.data.url ?? ''} state={current.data} />}
      </CardBody>
    </Card>
  );
}

function AiServerForm({ state }: { state: AiEndpoint }) {
  const qc = useQueryClient();
  const [url, setUrl] = useState(state.url ?? '');
  const [probe, setProbe] = useState<AiProbe | null>(null);
  const test = useMutation({ mutationFn: () => aiEndpointApi.test(url.trim() || null), onSuccess: setProbe, onMutate: () => setProbe(null) });
  const save = useMutation({
    mutationFn: (value: string | null) => aiEndpointApi.save(value),
    onSuccess: (data) => { qc.setQueryData(['ai-endpoint'], data); void qc.invalidateQueries({ queryKey: ['models-detailed'] }); },
  });
  const dirty = (url.trim() || null) !== (state.url ?? null);
  const error = test.error ?? save.error;

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">
        The Ollama-compatible server this store&apos;s agent uses for intent detection, replies and embeddings.
        Leave it empty to use the server default.
      </p>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted">In use</span>
        <code className="px-1.5 py-0.5 rounded bg-surface-3 break-all">{state.effective_url}</code>
        <Badge tone={state.source === 'store' ? 'brand' : 'slate'}>{state.source === 'store' ? 'this store' : 'server default'}</Badge>
      </div>
      <Field label="AI API URL" hint={`For example http://host.docker.internal:11434. Default: ${state.default_url}`}>
        {(p) => (
          <Input {...p} type="url" inputMode="url" autoComplete="off" spellCheck={false} placeholder={state.default_url}
            value={url} maxLength={300} onChange={(e) => { setUrl(e.target.value); setProbe(null); }} />
        )}
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" onClick={() => test.mutate()} disabled={test.isPending}>
          <PlugZap size={14} /> {test.isPending ? 'Testing…' : 'Test connection'}
        </Button>
        <Button size="sm" onClick={() => save.mutate(url.trim() || null)} disabled={!dirty || save.isPending}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
        {state.url && <Button size="sm" variant="ghost" onClick={() => { setUrl(''); save.mutate(null); }} disabled={save.isPending}>Use server default</Button>}
      </div>
      <FormStatus error={error} ok={save.isSuccess && !dirty ? 'Saved. New conversations use this server.' : null} />
      {probe && <ProbeResult probe={probe} />}
    </div>
  );
}

function ProbeResult({ probe }: { probe: AiProbe }) {
  return (
    <div role="status" className="rounded-lg border border-border p-3 text-xs space-y-2">
      <div className="flex items-center gap-1.5">
        {probe.ok ? <CheckCircle2 size={15} className="text-success" /> : <XCircle size={15} className="text-danger" />}
        <span className="font-medium">{probe.ok ? `Connected in ${probe.ms} ms` : 'Not reachable'}</span>
        <span className="text-muted break-all">{probe.url}</span>
      </div>
      {probe.error && <p className="text-danger">{probe.error}</p>}
      {probe.ok && probe.kind === 'health' && <p className="text-warning">The server answered /health but not Ollama&apos;s /api/tags: the agent needs an Ollama-compatible API.</p>}
      {probe.models.length > 0 && (
        <div>
          <p className="text-muted mb-1">{probe.models.length} model{probe.models.length === 1 ? '' : 's'} available</p>
          <ul className="flex flex-wrap gap-1">
            {probe.models.map((m) => <li key={m.name}><Badge className="font-mono">{m.name}</Badge></li>)}
          </ul>
        </div>
      )}
    </div>
  );
}
