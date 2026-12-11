'use client';
// Models and tools. Models tab: one model picker per pipeline role (docs/studio-v2-design.md §8).
// Tools tab: the Alayon Studio default tools (Alayon POS API) and the store's custom tools.
// Tool log: every tool call with its input, steps and output (components/models/ToolLog.tsx).
// AI server tab: the store's AI server and installing models on it.
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FlaskConical, PencilLine } from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can } from '@/lib/auth/roles';
import { Page, PageHeader } from '@/components/layout/Page';
import { Card, CardBody, CardTitle } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Tabs } from '@/components/ui/Tabs';
import { Empty } from '@/components/ui/Empty';
import { Loading, LoadError } from '@/components/ui/State';
import { intentsApi, modelRolesApi, toolArgs, type ToolSpec } from '@/lib/api/studio';
import { CustomTools } from '@/components/models/CustomTools';
import { RolePickers } from '@/components/models/RolePickers';
import { AiServerCard } from '@/components/models/AiServerCard';
import { InstallModel } from '@/components/models/InstallModel';
import { Button } from '@/components/ui/Button';
import { ToolTester } from '@/components/models/ToolTester';
import { ToolLog } from '@/components/models/ToolLog';

type Tab = 'models' | 'tools' | 'audit' | 'server';

/** Install from Ollama, under the AI server: the installed list comes from the role pickers' list. */
function InstallOnServer() {
  const roles = useQuery({ queryKey: ['model-roles'], queryFn: ({ signal }) => modelRolesApi.list(signal) });
  const installed = [...(roles.data?.options.chat ?? []), ...(roles.data?.options.embed ?? [])]
    .filter((o) => o.installed).map((o) => o.model_name);
  return <InstallModel installed={[...new Set(installed)].sort()} />;
}

function ToolsTab({ canWrite }: { canWrite: boolean }) {
  const [testing, setTesting] = useState<string | null>(null);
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
  const all = tools.data?.tools ?? [];
  const storeType = tools.data?.business_type ?? null;
  const defaults = all.filter((t) => t.source === 'default');
  const typeLabel = (t: string) => t.toLowerCase().replace(/_/g, ' ');
  const row = (t: ToolSpec) => (
    <li key={t.name} className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-mono text-sm">{t.name}</span>
        {t.mutating ? <Badge tone="yellow"><PencilLine size={11} /> writes POS data</Badge> : <Badge tone="green">read only</Badge>}
        {t.business_types?.length ? <Badge>{t.business_types.map(typeLabel).join(', ')}</Badge> : t.source === 'default' ? <Badge>every store</Badge> : null}
        {(usedBy.get(t.name) ?? []).map((n) => <Badge key={n} tone="brand" className="font-mono">{n}</Badge>)}
        <Button size="sm" variant={testing === t.name ? 'secondary' : 'ghost'} className="ml-auto" aria-expanded={testing === t.name}
          onClick={() => setTesting(testing === t.name ? null : t.name)}><FlaskConical size={12} aria-hidden /> Test</Button>
      </div>
      <p className="text-xs text-muted mt-1">{t.description}</p>
      {!!t.endpoints?.length && (
        <p className="text-xs mt-1"><span className="text-muted">Alayon POS API: </span>
          {t.endpoints.map((e) => <span key={e} className="font-mono mr-2">{e}</span>)}
        </p>
      )}
      {toolArgs(t).length > 0 && (
        <p className="text-xs mt-1"><span className="text-muted">Arguments: </span>
          {toolArgs(t).map((a) => <span key={a} className="font-mono mr-2">{a}{t.requires.includes(a) ? '*' : ''}</span>)}
        </p>
      )}
      {testing === t.name && <ToolTester tool={t} canWrite={canWrite} onClose={() => setTesting(null)} />}
    </li>
  );
  if (tools.isLoading) return <Card><CardBody><Loading rows={4} /></CardBody></Card>;
  if (tools.isError) return <Card><LoadError what="the tools" error={tools.error} onRetry={() => tools.refetch()} /></Card>;
  return (
    <Card>
        <CardTitle
          title="Alayon Studio default tools"
          sub={`Read and act on this store's data through the Alayon POS API, with the POS's own permissions and rules${storeType ? `. Shown for a ${typeLabel(storeType)} store` : ''}. An intent must list a tool before the agent calls it.`}
        />
        {!defaults.length
          ? <Empty title="No default tools" description="The POS connection is off (POS_API_URL), so the agent has no store data tools." />
          : <ul className="divide-y divide-border border-t border-border">{defaults.map(row)}</ul>}
    </Card>
  );
}

export default function ModelsPage() {
  const { session } = useAuth();
  const canEdit = can(session?.user.role, 'system.manage');
  const isOwner = session?.user.role === 'owner';
  const [tab, setTab] = useState<Tab>('models');
  return (
    <Page>
      <PageHeader title="Models and tools" description="Which model runs each step of the agent, the tools it can call, and the AI server it runs on." />
      <Tabs tabs={[{ key: 'models', label: 'Models' }, { key: 'tools', label: 'Tools' }, { key: 'audit', label: 'Tool log' }, { key: 'server', label: 'AI server' }]} value={tab} onChange={setTab}>
        {tab === 'models' && <div className="pt-4 max-w-3xl"><RolePickers canEdit={canEdit} isOwner={isOwner} /></div>}
        {tab === 'tools' && <div className="space-y-4 pt-4">{canEdit && <CustomTools />}<ToolsTab canWrite={canEdit} /></div>}
        {tab === 'audit' && <Card className="mt-4"><ToolLog /></Card>}
        {tab === 'server' && (
          <div className="space-y-4 pt-4 max-w-3xl"><AiServerCard canEdit={canEdit} />{canEdit && <InstallOnServer />}</div>
        )}
      </Tabs>
    </Page>
  );
}
