'use client';
// Models and tools. Models tab: one model picker per pipeline role (docs/studio-v2-design.md §8).
// Tools tab: custom tools and the POS tool registry. Tool log: recent tool calls.
// Server tab: the store's AI server, installing models on it, and the stores (was Settings).
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PencilLine } from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can } from '@/lib/auth/roles';
import { Page, PageHeader } from '@/components/layout/Page';
import { Card, CardBody, CardTitle } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Tabs } from '@/components/ui/Tabs';
import { Empty } from '@/components/ui/Empty';
import { Loading, LoadError } from '@/components/ui/State';
import { intentsApi, modelRolesApi, modelsApi, toolArgs } from '@/lib/api/studio';
import { dateTime, duration } from '@/lib/format';
import { CustomTools } from '@/components/models/CustomTools';
import { RolePickers } from '@/components/models/RolePickers';
import { AiServerCard } from '@/components/models/AiServerCard';
import { InstallModel } from '@/components/models/InstallModel';
import { StoresCard } from '@/components/models/StoresCard';

type Tab = 'models' | 'tools' | 'audit' | 'server';

/** Install from Ollama, under the AI server: the installed list comes from the role pickers' list. */
function InstallOnServer() {
  const roles = useQuery({ queryKey: ['model-roles'], queryFn: ({ signal }) => modelRolesApi.list(signal) });
  const installed = [...(roles.data?.options.chat ?? []), ...(roles.data?.options.embed ?? [])]
    .filter((o) => o.installed).map((o) => o.model_name);
  return <InstallModel installed={[...new Set(installed)].sort()} />;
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
  const isOwner = session?.user.role === 'owner';
  const [tab, setTab] = useState<Tab>('models');
  return (
    <Page>
      <PageHeader title="Models and tools" description="Which model runs each step of the agent, the tools it can call, and the AI server it runs on." />
      <Tabs tabs={[{ key: 'models', label: 'Models' }, { key: 'tools', label: 'Tools' }, { key: 'audit', label: 'Tool log' }, { key: 'server', label: 'Server and stores' }]} value={tab} onChange={setTab}>
        {tab === 'models' && <div className="pt-4 max-w-3xl"><RolePickers canEdit={canEdit} isOwner={isOwner} /></div>}
        {tab === 'tools' && <div className="space-y-4 pt-4">{canEdit && <CustomTools />}<ToolsTab /></div>}
        {tab === 'audit' && <Card className="mt-4"><AuditTab /></Card>}
        {tab === 'server' && (
          <div className="grid gap-4 pt-4 lg:grid-cols-2">
            <div className="space-y-4 min-w-0"><AiServerCard canEdit={canEdit} />{canEdit && <InstallOnServer />}</div>
            <div className="min-w-0">{canEdit && <StoresCard />}</div>
          </div>
        )}
      </Tabs>
    </Page>
  );
}
