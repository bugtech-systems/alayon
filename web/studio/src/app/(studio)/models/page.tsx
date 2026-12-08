'use client';
// Models and tools. Models tab: the registry (one edit sheet for new and existing models),
// which model each pipeline step uses, a direct test chat and installing a base model from
// Ollama. Tools tab: custom tools and the POS tool registry. Tool log: recent tool calls.
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Send, PencilLine, Plus, Download } from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can } from '@/lib/auth/roles';
import { Page, PageHeader } from '@/components/layout/Page';
import { Card, CardBody, CardTitle } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Field } from '@/components/ui/Field';
import { Input, Textarea } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { Sheet } from '@/components/ui/Sheet';
import { Tabs } from '@/components/ui/Tabs';
import { Empty } from '@/components/ui/Empty';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';
import { intentsApi, modelsApi, settingsApi, toolArgs, type ModelRow } from '@/lib/api/studio';
import { api } from '@/lib/api/client';
import { dateTime, duration } from '@/lib/format';
import { useAgentSettings } from '@/components/settings/AgentSettingsForm';
import { CustomTools } from '@/components/settings/CustomTools';

type Tab = 'models' | 'tools' | 'audit';

// Every setting holds a registry name (ai_models.name): the agent looks models up by name.
const PROCESS_MODELS = [
  ['default_model', 'Default reply model', 'Used when a step or intent names no model.'],
  ['classify_model', 'Intent classification', 'Picks the intent, slots and tool.'],
  ['compose_model', 'Reply composition', 'Calls the tools and writes the reply.'],
  ['fallback_model_id', 'Fallback', 'Used when the main model fails.'],
  ['embed_model', 'Retrieval embeddings', 'Turns knowledge and examples into vectors.'],
] as const;
type ProcessKey = (typeof PROCESS_MODELS)[number][0];

const gb = (n?: number) => (n ? `${(n / 1e9).toFixed(1)} GB` : null);

function ProcessModels({ models, canEdit }: { models: ModelRow[]; canEdit: boolean }) {
  const settings = useAgentSettings();
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: ({ key, value }: { key: ProcessKey; value: string }) => settingsApi.patch({ [key]: value || null }),
    onSuccess: () => Promise.all([
      client.invalidateQueries({ queryKey: ['agent-settings'] }),
      client.invalidateQueries({ queryKey: ['models-detailed'] }),
    ]),
  });
  return (
    <Card>
      <CardTitle title="Process defaults" sub="Which model runs each step. Intents can still choose their own." />
      <CardBody>
        {settings.isLoading ? <Loading rows={3} /> : settings.isError ? <LoadError what="the settings" error={settings.error} onRetry={() => settings.refetch()} className="p-0" /> : (
          <div className="grid gap-3 sm:grid-cols-2">
            {PROCESS_MODELS.map(([key, label, hint]) => {
              const configured = settings.data?.[key] ?? settings.data?.metadata?.[key];
              const value = typeof configured === 'string' ? configured : '';
              const names = models.filter((m) => m.is_active && (key === 'embed_model' ? m.role === 'embed' : m.role !== 'embed')).map((m) => m.name);
              return (
                <Field key={key} label={label} hint={hint}>
                  {(p) => (
                    <Select {...p} value={value} disabled={!canEdit || save.isPending} onChange={(e) => save.mutate({ key, value: e.target.value })}>
                      <option value="">Server default</option>
                      {value && !names.includes(value) && <option value={value}>{value} (not registered)</option>}
                      {names.map((name) => <option key={name}>{name}</option>)}
                    </Select>
                  )}
                </Field>
              );
            })}
          </div>
        )}
        <FormStatus className="mt-3" error={save.error} ok={save.isSuccess ? 'Saved.' : null} />
      </CardBody>
    </Card>
  );
}

function InstallModel({ installed }: { installed: string[] }) {
  const [name, setName] = useState('');
  const client = useQueryClient();
  const pull = useMutation({
    mutationFn: async (tag: string) => {
      const result = await api<string | { status: string; message?: string }>('/models/ollama/pull', { method: 'POST', body: { name: tag } });
      const final = typeof result === 'string' ? JSON.parse(result.trim().split('\n').at(-1) ?? '{}') : result;
      if (final.status !== 'success') throw new Error(final.message || 'Ollama did not confirm that the model was installed.');
    },
    onSuccess: () => { setName(''); return client.invalidateQueries({ queryKey: ['models-detailed'] }); },
  });
  return (
    <Card>
      <CardTitle title="Install from Ollama" sub="Downloads a base model onto the AI server. Large models take several minutes." />
      <CardBody className="space-y-3">
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim() && !pull.isPending) pull.mutate(name.trim()); }}>
          <Input aria-label="Ollama model tag" placeholder="e.g. qwen2.5:3b" value={name} required maxLength={120} disabled={pull.isPending} onChange={(e) => setName(e.target.value)} />
          <Button type="submit" disabled={pull.isPending || !name.trim()}><Download size={14} /> {pull.isPending ? 'Installing…' : 'Install'}</Button>
        </form>
        <FormStatus error={pull.error} ok={pull.isSuccess ? 'Model installed. Add it to the registry with New model.' : null} />
        <details className="text-sm">
          <summary className="cursor-pointer text-muted">Installed on the server ({installed.length})</summary>
          <ul className="mt-2 space-y-1 font-mono text-xs">{installed.map((tag) => <li key={tag}>{tag}</li>)}</ul>
        </details>
      </CardBody>
    </Card>
  );
}

// One editor for new and existing models. The name is fixed once created: intents and
// settings refer to models by name.
function ModelSheet({ model, installed, onClose }: { model: ModelRow | null; installed: string[]; onClose: () => void }) {
  const [name, setName] = useState(model?.name ?? '');
  const [base, setBase] = useState(model?.model_name ?? '');
  const [description, setDescription] = useState(model?.description ?? '');
  const [system, setSystem] = useState(model?.system_prompt ?? '');
  const [temperature, setTemperature] = useState(String(model?.temperature ?? 0.2));
  const [context, setContext] = useState(String(model?.default_params?.num_ctx ?? ''));
  const [topP, setTopP] = useState(String(model?.default_params?.top_p ?? ''));
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: () => {
      // Empty fields fall back to Ollama's defaults: leave them out rather than store nulls.
      const default_params: Record<string, unknown> = { ...model?.default_params };
      delete default_params.num_ctx; delete default_params.top_p;
      if (context) default_params.num_ctx = Number(context);
      if (topP) default_params.top_p = Number(topP);
      const fields = { model_name: base, description: description.trim(), system_prompt: system, temperature: Number(temperature) };
      return model
        ? api<ModelRow>(`/models/${encodeURIComponent(model.id)}`, { method: 'PATCH', body: { ...fields, default_params } })
        : api<ModelRow>('/models', { method: 'POST', body: { name: name.trim(), ...fields, metadata: { description: description.trim(), default_params, source: 'custom' } } });
    },
    onSuccess: async () => { await client.invalidateQueries({ queryKey: ['models-detailed'] }); onClose(); },
  });
  const tags = [...new Set([base, ...installed].filter(Boolean))];
  const embed = model?.role === 'embed';
  const formId = 'model-sheet-form';
  return (
    <Sheet open onClose={onClose} title={model ? `Edit ${model.name}` : 'New model'}
      description={model ? 'Changes apply to the next turn.' : 'A registry entry: a base model from Ollama with its own instructions and settings.'}
      footer={<div className="flex items-center gap-2">
        <FormStatus className="mr-auto" error={save.error} />
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button type="submit" form={formId} disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save model'}</Button>
      </div>}>
      <form id={formId} className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (name.trim() && base && !save.isPending) save.mutate(); }}>
        <Field label="Name" hint={model ? 'Intents and settings refer to this name, so it cannot change.' : 'Lowercase letters, digits and dashes, e.g. alayon-compose.'}>
          {(p) => <Input {...p} value={name} required maxLength={100} readOnly={!!model} pattern="[a-z0-9][a-z0-9._:\-]*" onChange={(e) => setName(e.target.value)} />}
        </Field>
        <Field label="Base model" hint="An Ollama tag installed on the AI server.">
          {(p) => (
            <Select {...p} value={base} required onChange={(e) => setBase(e.target.value)}>
              <option value="">Choose an installed tag</option>
              {tags.map((tag) => <option key={tag}>{tag}{installed.includes(tag) ? '' : ' (not installed)'}</option>)}
            </Select>
          )}
        </Field>
        <Field label="Description">{(p) => <Input {...p} value={description} maxLength={200} onChange={(e) => setDescription(e.target.value)} />}</Field>
        {!embed && <>
          <Field label="System instruction" hint="The model's standing instructions, sent with every request.">
            {(p) => <Textarea {...p} rows={5} value={system} maxLength={12000} onChange={(e) => setSystem(e.target.value)} />}
          </Field>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Temperature" hint="0 to 2">{(p) => <Input {...p} type="number" required min={0} max={2} step="any" value={temperature} onChange={(e) => setTemperature(e.target.value)} />}</Field>
            <Field label="Context length">{(p) => <Input {...p} type="number" min={256} step={1} value={context} placeholder="Ollama default" onChange={(e) => setContext(e.target.value)} />}</Field>
            <Field label="Top P">{(p) => <Input {...p} type="number" min={0} max={1} step="any" value={topP} placeholder="Ollama default" onChange={(e) => setTopP(e.target.value)} />}</Field>
          </div>
        </>}
      </form>
    </Sheet>
  );
}

function ModelItem({ m, canEdit, isDefault, onEdit }: { m: ModelRow; canEdit: boolean; isDefault: boolean; onEdit: () => void }) {
  const qc = useQueryClient();
  const toggle = useMutation({
    mutationFn: (is_active: boolean) => modelsApi.update(m.id, { is_active }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['models-detailed'] }),
  });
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
          {[m.model_name ?? m.name, m.role !== 'embed' && m.temperature != null ? `temp ${m.temperature}` : null, m.parameter_size, m.quantization_level, gb(m.size),
            m.example_count ? `${m.example_count} examples` : null].filter(Boolean).join(' · ')}
        </p>
        {m.description && <p className="text-xs text-muted mt-0.5">{m.description}</p>}
        {toggle.isError && <FormStatus className="mt-1" error={toggle.error} />}
      </div>
      {canEdit && <>
        <label className="flex items-center gap-1.5 text-xs text-muted">
          <input type="checkbox" role="switch" className="accent-brand-500" checked={m.is_active} disabled={toggle.isPending}
            onChange={(e) => toggle.mutate(e.target.checked)} /> Active
        </label>
        <Button size="sm" variant="secondary" onClick={onEdit}><PencilLine size={13} /> Edit</Button>
      </>}
    </li>
  );
}

function ModelList({ data, canEdit, onRetry, error, loading }: {
  data?: Awaited<ReturnType<typeof modelsApi.list>>; canEdit: boolean; onRetry: () => void; error: unknown; loading: boolean;
}) {
  const [editing, setEditing] = useState<ModelRow | 'new' | null>(null);
  const list = data?.models ?? [];
  const dm = data?.default_model;
  return (
    <Card>
      <CardTitle title="Models" sub="Registered models. Inactive ones are skipped by the agent."
        actions={canEdit && data ? <Button size="sm" onClick={() => setEditing('new')}><Plus size={14} /> New model</Button> : undefined} />
      {loading ? <CardBody><Loading rows={4} /></CardBody> : error ? <LoadError what="the models" error={error} onRetry={onRetry} /> : <>
        {data?.ollama_error && <p role="alert" className="mx-4 mb-2 text-xs text-warning">Ollama did not answer ({data.ollama_error}). Installed status may be wrong.</p>}
        {list.length === 0 ? <Empty title="No models registered" description="Install a base model, then add it with New model." /> : (
          <ul className="divide-y divide-border border-t border-border">
            {list.map((m) => <ModelItem key={m.id} m={m} canEdit={canEdit} isDefault={m.is_default === true || (!!dm && (m.name === dm || m.model_name === dm))} onEdit={() => setEditing(m)} />)}
          </ul>
        )}
      </>}
      {editing && <ModelSheet key={editing === 'new' ? 'new' : editing.id} model={editing === 'new' ? null : editing}
        installed={data?.installed_tags ?? []} onClose={() => setEditing(null)} />}
    </Card>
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
      <CardTitle title="Test a model" sub="Talks to the model directly: no intents, memory or tools." />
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
              <FormStatus error={run.error} fallback="The model did not answer." />
              {run.data && <div className="rounded-lg border border-border bg-surface-2 p-3 text-sm whitespace-pre-wrap">{run.data.text || <span className="text-muted">(empty reply)</span>}<p className="text-[11px] text-muted mt-2">{duration(run.data.ms)}</p></div>}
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
  const list = tools.data?.tools ?? [];
  return (
    <Card>
      <CardTitle title="All tools" sub="What the agent can call, with the intents that use each tool." />
      {tools.isLoading ? <CardBody><Loading rows={4} /></CardBody> : tools.isError ? <LoadError what="the tools" error={tools.error} onRetry={() => tools.refetch()} /> :
        !list.length ? <Empty title="No tools" description="The API has no tools registered." /> : (
          <ul className="divide-y divide-border border-t border-border">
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
        )}
    </Card>
  );
}

function AuditTab() {
  const audit = useQuery({ queryKey: ['tool-audit'], queryFn: ({ signal }) => modelsApi.toolAudit(signal), refetchInterval: 15_000 });
  if (audit.isLoading) return <Loading rows={5} className="p-4" />;
  if (audit.isError) return <LoadError what="the tool log" error={audit.error} onRetry={() => audit.refetch()} />;
  const rows = audit.data?.rows ?? [];
  if (!rows.length) return <Empty title="No tool calls yet" description="Every tool call the agent makes is logged here." />;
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
              <td className="px-4 py-2 text-xs text-muted whitespace-nowrap">{dateTime(Number(r.created_at))}</td>
              <td className="px-2 py-2 font-mono text-xs">{r.tool}</td>
              <td className="px-2 py-2 text-xs">{r.phase ?? '—'}</td>
              <td className="px-2 py-2 text-xs">{r.channel ?? '—'}</td>
              <td className="px-2 py-2 text-xs">{r.ok ? <Badge tone="green">ok</Badge> : <><Badge tone="red">failed</Badge>{r.error && <p className="text-danger mt-1 max-w-xs truncate" title={r.error}>{r.error}</p>}</>}</td>
              <td className="px-2 py-2 text-xs text-right">{duration(r.duration_ms ?? undefined) || '—'}</td>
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
      <PageHeader title="Models and tools" description="The local models the agent runs on and the tools it can call." />
      <Tabs tabs={[{ key: 'models', label: 'Models', badge: list.length || undefined }, { key: 'tools', label: 'Tools' }, { key: 'audit', label: 'Tool log' }]} value={tab} onChange={setTab}>
        {tab === 'models' && (
          <div className="grid lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)] gap-4 pt-4">
            <div className="space-y-4 min-w-0">
              <ModelList data={models.data} canEdit={canEdit} loading={models.isLoading} error={models.isError ? models.error : null} onRetry={() => models.refetch()} />
              <ProcessModels models={list} canEdit={canEdit} />
            </div>
            <div className="space-y-4 min-w-0">
              <TestChat models={list} />
              {canEdit && <InstallModel installed={models.data?.installed_tags ?? []} />}
            </div>
          </div>
        )}
        {tab === 'tools' && <div className="space-y-4 pt-4">{canEdit && <CustomTools />}<ToolsTab /></div>}
        {tab === 'audit' && <Card className="mt-4"><AuditTab /></Card>}
      </Tabs>
    </Page>
  );
}
