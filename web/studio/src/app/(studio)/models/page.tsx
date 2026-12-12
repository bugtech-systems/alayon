'use client';
// Models and tools. Models tab: one model picker per pipeline role (docs/studio-v2-design.md §8).
// Tools tab: the Alayon Studio default tools (Alayon POS API) and the store's custom tools.
// Tool log: every tool call with its input, steps and output (components/models/ToolLog.tsx).
// Servers tab: the store's Alayon POS connection, its AI server and installing models on it.
import { Suspense, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useSearchParams } from 'next/navigation';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can } from '@/lib/auth/roles';
import { Page, PageHeader } from '@/components/layout/Page';
import { Card } from '@/components/ui/Card';
import { Tabs } from '@/components/ui/Tabs';
import { modelRolesApi } from '@/lib/api/studio';
import { CustomTools } from '@/components/models/CustomTools';
import { RolePickers } from '@/components/models/RolePickers';
import { AiServerCard } from '@/components/models/AiServerCard';
import { PosConnectionCard } from '@/components/models/PosConnectionCard';
import { InstallModel } from '@/components/models/InstallModel';
import { DefaultTools } from '@/components/models/DefaultTools';
import { ToolLog } from '@/components/models/ToolLog';

type Tab = 'models' | 'tools' | 'audit' | 'server';
const TABS: Tab[] = ['models', 'tools', 'audit', 'server'];

/** Install from Ollama, under the AI server: the installed list comes from the role pickers' list. */
function InstallOnServer() {
  const roles = useQuery({ queryKey: ['model-roles'], queryFn: ({ signal }) => modelRolesApi.list(signal) });
  const installed = [...(roles.data?.options.chat ?? []), ...(roles.data?.options.embed ?? [])]
    .filter((o) => o.installed).map((o) => o.model_name);
  return <InstallModel installed={[...new Set(installed)].sort()} />;
}

export default function ModelsPage() {
  return <Suspense><Models /></Suspense>;
}

function Models() {
  const { session } = useAuth();
  const canEdit = can(session?.user.role, 'system.manage');
  const isOwner = session?.user.role === 'owner';
  const params = useSearchParams();
  const wanted = params.get('tab');
  const [tab, setTab] = useState<Tab>(TABS.includes(wanted as Tab) ? (wanted as Tab) : 'models');
  return (
    <Page>
      <PageHeader title="Models and tools" description="Which model runs each step of the agent, the tools it can call, and the AI server it runs on." />
      <Tabs tabs={[{ key: 'models', label: 'Models' }, { key: 'tools', label: 'Tools' }, { key: 'audit', label: 'Tool log' }, { key: 'server', label: 'Servers' }]} value={tab} onChange={setTab}>
        {tab === 'models' && <div className="pt-4 max-w-3xl"><RolePickers canEdit={canEdit} isOwner={isOwner} /></div>}
        {tab === 'tools' && <div className="space-y-4 pt-4">{canEdit && <CustomTools />}<DefaultTools canWrite={canEdit} /></div>}
        {tab === 'audit' && <Card className="mt-4"><ToolLog /></Card>}
        {tab === 'server' && (
          <div className="space-y-4 pt-4 max-w-3xl"><PosConnectionCard canEdit={canEdit} /><AiServerCard canEdit={canEdit} />{canEdit && <InstallOnServer />}</div>
        )}
      </Tabs>
    </Page>
  );
}
