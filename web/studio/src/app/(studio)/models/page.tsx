'use client';
// Models and tools: the model registry (installed in Ollama or not, active, temperature),
// a quick test chat against any installed model, the POS tool registry the agent can
// call, and the recent tool audit log.
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Send, PencilLine } from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can } from '@/lib/auth/roles';
import { Page, PageHeader } from '@/components/layout/Page';
import { Card, CardBody, CardHeader } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Input, Textarea } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Tabs } from '@/components/ui/Tabs';
import { Empty } from '@/components/ui/Empty';
import { intentsApi, modelsApi, toolArgs, type ModelRow } from '@/lib/api/studio';
import { ApiError } from '@/lib/api/client';

type Tab = 'models' | 'tools' | 'audit';

const gb = (n?: number) => (n ? `${(n / 1e9).toFixed(1)} GB` : null);
const when = (v: number | string) => new Date(Number(v)).toLocaleString();

function LoadError({ onRetry, what }: { onRetry: () => void; what: string }) {
  return <div role="alert" className="p-4 text-sm text-danger space-y-2"><p>Could not load {what}.</p><Button size="sm" variant="secondary" onClick={onRetry}>Retry</Button></div>;
}

function ModelRowView({ m, canEdit, isDefault }: { m: ModelRow; canEdit: boolean; isDefault: boolean }) {
  const qc = useQueryClient();
  const [temp, setTemp] = useState(String(m.temperature ?? ''));
  const save = useMutation({
    mutationFn: (body: Parameters<typeof modelsApi.update>[1]) => modelsApi.update(m.id, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['models-detailed'] }),
  });
  const tempOk = temp.trim() !== '' && Number.isFinite(Number(temp)) && Number(temp) >= 0 && Number(temp) <= 2;
  return (
    <li className="px-4 py-3 flex flex-wrap items-center gap-x-4 gap-y-2">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-sm">{m.name}</span>
          {isDefault && <Badge tone="brand">default</Badge>}
          <Badge tone={m.role === 'embed' ? 'purple' : 'blue'}>{m.role === 'embed' ? 'embeddings' : 'chat'}</Badge>
          {m.installed ? <Badge tone="green">installed</Badge> : <Badge tone="yellow">not in Ollama</Badge>}
          {!m.is_active && <Badge>inactive</Badge>}
        </div>
        <p className="text-xs text-muted mt-0.5 font-mono truncate">
          {m.model_name ?? m.name}{[m.parameter_size, m.quantization_level, gb(m.size)].filter(Boolean).map((x) => ` · ${x}`).join('')}
          {m.example_count ? ` · ${m.example_count} examples` : ''}
        </p>
        {m.description && <p className="text-xs text-muted mt-0.5">{m.description}</p>}
      </div>
      {m.role !== 'embed' && (
        <label className="flex items-center gap-1.5 text-xs text-muted">Temperature
          <Input className="w-16 h-8" inputMode="decimal" value={temp} disabled={!canEdit || save.isPending} onChange={(e) => setTemp(e.target.value)}
            aria-invalid={!tempOk || undefined} onBlur={() => { if (tempOk && Number(temp) !== m.temperature) save.mutate({ temperature: Number(temp) }); }} />
        </label>
      )}
      <label className="flex items-center gap-1.5 text-xs text-muted">
        <input type="checkbox" role="switch" className="accent-brand-500" checked={m.is_active} disabled={!canEdit || save.isPending}
          onChange={(e) => save.mutate({ is_active: e.target.checked })} /> Active
      </label>
      {save.isError && <p role="alert" className="basis-full text-xs text-danger">{save.error instanceof ApiError ? save.error.message : 'Could not save'}</p>}
    </li>
  );
}

function TestChat({ models }: { models: ModelRow[] }) {
  const usable = models.filter((m) => m.role !== 'embed' && m.installed);
  const [model, setModel] = useState('');
  const [system, setSystem] = useState('');
  const [msg, setMsg] = useState('Magkano po ang 5 gallon refill?');
  const pick = model || usable[0]?.model_name || usable[0]?.name || '';
  const run = useMutation({
    mutationFn: async () => { const t0 = performance.now(); const r = await modelsApi.testChat(pick, msg.trim(), system.trim() || undefined); return { text: r.message?.content ?? '', ms: performance.now() - t0 }; },
  });
  return (
    <Card>
      <CardHeader><h2 className="text-sm font-semibold">Test a model</h2><p className="text-xs text-muted">Talks to the model directly: no intents, memory or tools.</p></CardHeader>
      <CardBody>
        {usable.length === 0 ? <p className="text-sm text-muted">No chat model is installed in Ollama.</p> : (
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (msg.trim()) run.mutate(); }}>
            <Select aria-label="Model" value={pick} onChange={(e) => setModel(e.target.value)} disabled={run.isPending}>
              {usable.map((m) => <option key={m.id} value={m.model_name ?? m.name}>{m.name}</option>)}
            </Select>
            <Textarea aria-label="System prompt (optional)" rows={2} placeholder="System prompt (optional)" value={system} onChange={(e) => setSystem(e.target.value)} disabled={run.isPending} />
            <div className="flex gap-2">
              <Input aria-label="Message" value={msg} onChange={(e) => setMsg(e.target.value)} disabled={run.isPending} />
              <Button type="submit" disabled={run.isPending || !msg.trim()}><Send size={14} /> {run.isPending ? 'Waiting…' : 'Send'}</Button>
            </div>
            <div aria-live="polite">
              {run.isPending && <div className="skeleton h-16" />}
              {run.isError && <p role="alert" className="text-xs text-danger">{run.error instanceof ApiError ? run.error.message : 'The model did not answer'}</p>}
              {run.data && <div className="rounded-lg border border-border bg-surface-2 p-3 text-sm whitespace-pre-wrap">{run.data.text || <span className="text-muted">(empty reply)</span>}<p className="text-[11px] text-muted mt-2">{(run.data.ms / 1000).toFixed(1)} s</p></div>}
            </div>
          </form>
        )}
      </CardBody>
    </Card>
  );
}

function ToolsTab() {
  const tools = useQuery({ queryKey: ['tool-specs'], queryFn: () => intentsApi.tools() });
  const intents = useQuery({ queryKey: ['intent-catalog'], queryFn: ({ signal }) => intentsApi.list(signal) });
  const usedBy = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const i of intents.data?.data ?? []) {
      const names = new Set([i.tool_name, ...(((i.metadata?.tool_names as string[] | undefined) ?? []))].filter(Boolean) as string[]);
      for (const n of names) map.set(n, [...(map.get(n) ?? []), i.name]);
    }
    return map;
  }, [intents.data]);
  if (tools.isLoading) return <div className="skeleton h-40 m-4" />;
  if (tools.isError) return <LoadError what="the tools" onRetry={() => tools.refetch()} />;
  const list = tools.data?.tools ?? [];
  if (!list.length) return <Empty title="No tools" description="The API has no POS tools registered." />;
  return (
    <ul className="divide-y divide-border">
      {list.map((t) => (
        <li key={t.name} className="px-4 py-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-sm">{t.name}</span>
            {t.mutating ? <Badge tone="yellow"><PencilLine size={11} /> writes POS data</Badge> : <Badge tone="green">read only</Badge>}
            {(usedBy.get(t.name) ?? []).map((n) => <Badge key={n} tone="brand" className="font-mono">{n}</Badge>)}
          </div>
          <p className="text-xs text-muted mt-1">{t.description}</p>
          {toolArgs(t).length > 0 && (
            <p className="text-xs mt-1"><span className="text-muted">Arguments: </span>
              {toolArgs(t).map((a) => <span key={a} className="font-mono mr-2">{a}{t.requires.includes(a) ? '*' : ''}</span>)}
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}

function AuditTab() {
  const audit = useQuery({ queryKey: ['tool-audit'], queryFn: ({ signal }) => modelsApi.toolAudit(signal), refetchInterval: 15_000 });
  if (audit.isLoading) return <div className="skeleton h-40 m-4" />;
  if (audit.isError) return <LoadError what="the tool log" onRetry={() => audit.refetch()} />;
  const rows = audit.data?.rows ?? [];
  if (!rows.length) return <Empty title="No tool calls yet" description="Every POS tool call the agent makes is logged here." />;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm min-w-[640px]">
        <thead><tr className="text-left text-xs text-muted border-b border-border">
          <th scope="col" className="px-4 py-2">When</th><th scope="col" className="px-2 py-2">Tool</th><th scope="col" className="px-2 py-2">Phase</th>
          <th scope="col" className="px-2 py-2">Channel</th><th scope="col" className="px-2 py-2">Result</th><th scope="col" className="px-2 py-2 text-right">Time</th>
        </tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-b border-border/60 align-top">
              <td className="px-4 py-2 text-xs text-muted whitespace-nowrap">{when(r.created_at)}</td>
              <td className="px-2 py-2 font-mono text-xs">{r.tool}</td>
              <td className="px-2 py-2 text-xs">{r.phase ?? '—'}</td>
              <td className="px-2 py-2 text-xs">{r.channel ?? '—'}</td>
              <td className="px-2 py-2 text-xs">{r.ok ? <Badge tone="green">ok</Badge> : <><Badge tone="red">failed</Badge>{r.error && <p className="text-danger mt-1 max-w-xs truncate" title={r.error}>{r.error}</p>}</>}</td>
              <td className="px-2 py-2 text-xs text-right">{r.duration_ms != null ? `${r.duration_ms} ms` : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function ModelsPage() {
  const { session } = useAuth();
  const canEdit = can(session?.user.role, 'system.manage');
  const [tab, setTab] = useState<Tab>('models');
  const models = useQuery({ queryKey: ['models-detailed'], queryFn: ({ signal }) => modelsApi.list(signal) });
  const list = models.data?.models ?? [];
  return (
    <Page>
      <PageHeader title="Models and tools" description="The local models the agent runs on and the POS tools it can call." />
      <Card>
        <Tabs tabs={[{ key: 'models', label: 'Models', badge: list.length || undefined }, { key: 'tools', label: 'POS tools' }, { key: 'audit', label: 'Tool log' }]} value={tab} onChange={setTab}>
          {tab === 'models' && (
            models.isLoading ? <div className="skeleton h-40 m-4" /> : models.isError ? <LoadError what="the models" onRetry={() => models.refetch()} /> : (
              <div className="grid lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)] gap-4 p-4">
                <div>
                  {models.data?.ollama_error && <p role="alert" className="mb-3 text-xs text-warning">Ollama did not answer ({models.data.ollama_error}). Installed status may be wrong.</p>}
                  {list.length === 0 ? <Empty title="No models registered" /> : (
                    <ul className="divide-y divide-border rounded-lg border border-border">
                      {list.map((m) => <ModelRowView key={m.id} m={m} canEdit={canEdit} isDefault={(m.model_name ?? m.name) === models.data?.default_model || m.is_default === true} />)}
                    </ul>
                  )}
                </div>
                <TestChat models={list} />
              </div>
            )
          )}
          {tab === 'tools' && <ToolsTab />}
          {tab === 'audit' && <AuditTab />}
        </Tabs>
      </Card>
    </Page>
  );
}
