'use client';
// Settings: the open store's agent switches (on/off, auto-reply, Train Mode, default
// model), its AI server URL, and its agent profile (persona, tone, language, length, creativity, understanding, when unsure).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { InstallModel } from '@/components/settings/InstallModel';
import { modelRolesApi } from '@/lib/api/studio';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can } from '@/lib/auth/roles';
import { Page, PageHeader } from '@/components/layout/Page';
import { Card, CardBody, CardTitle } from '@/components/ui/Card';
import { Switch } from '@/components/ui/Switch';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';
import { StoresCard } from '@/components/settings/StoresCard';
import Link from 'next/link';
import { AgentSettingsForm, useAgentSettings } from '@/components/settings/AgentSettingsForm';
import { PlaygroundSettings } from '@/components/settings/PlaygroundSettings';
import { AiServerCard } from '@/components/settings/AiServerCard';
import { settingsApi, type AgentSettings } from '@/lib/api/studio';

const TRAIN_MODES = [
  { key: 'off', label: 'Off', help: 'The agent only uses approved intents and memory.' },
  { key: 'guided', label: 'Guided', help: 'Replies to new kinds of questions wait for a person to approve them.' },
  { key: 'free', label: 'Free', help: 'The agent replies on its own and turns weak matches into proposals for review.' },
] as const;

export default function SettingsPage() {
  const { session, currentStore } = useAuth();
  const canEdit = can(session?.user.role, 'system.manage');
  const qc = useQueryClient();
  const settings = useAgentSettings();
  const s = settings.data ?? {};

  const patch = useMutation({
    mutationFn: (body: Partial<AgentSettings>) => settingsApi.patch(body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['agent-settings'] }),
  });
  const train = useMutation({
    mutationFn: (m: 'off' | 'guided' | 'free') => settingsApi.trainMode(m),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['agent-settings'] }),
  });
  const err = patch.error ?? train.error;
  const busy = !canEdit || patch.isPending || train.isPending;
  const trainMode = (s.train_mode ?? 'off') as (typeof TRAIN_MODES)[number]['key'];

  return (
    <Page>
      <PageHeader title="Settings" description={`The agent for ${currentStore?.name ?? 'this store'}. Every store has its own settings; Playground defaults are yours.`} />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
        <div className="space-y-4 min-w-0">
          <Card>
            <CardTitle title="Agent" sub={canEdit ? undefined : 'Only owners and managers can change these.'} />
            <CardBody className="space-y-1">
              {settings.isLoading ? <Loading rows={4} /> : settings.isError ? <LoadError what="the settings" error={settings.error} onRetry={() => settings.refetch()} className="p-0" /> : (
                <>
                  <div className="divide-y divide-border">
                    <Switch label="Agent on" help="When off, customer messages wait for staff." checked={s.enabled !== false} disabled={busy} onChange={(v) => patch.mutate({ enabled: v })} />
                    <Switch label="Reply automatically" help="When off, the agent drafts replies for staff to send." checked={s.auto_respond !== false} disabled={busy} onChange={(v) => patch.mutate({ auto_respond: v })} />
                  </div>
                  <fieldset className="pt-3 space-y-2">
                    <legend className="text-sm font-medium">Train Mode</legend>
                    {TRAIN_MODES.map((m) => (
                      <label key={m.key} className="flex items-start gap-2 text-sm">
                        <input type="radio" name="train-mode" className="mt-1 accent-brand-500" checked={trainMode === m.key} disabled={busy} onChange={() => train.mutate(m.key)} />
                        <span><span className="font-medium">{m.label}</span><span className="block text-xs text-muted">{m.help}</span></span>
                      </label>
                    ))}
                  </fieldset>
                  <p className="pt-4 text-xs text-muted">Which model runs each step is set in <Link href="/models" className="text-brand-300 hover:underline">Models and tools</Link>.</p>
                  <FormStatus className="pt-2" error={err} ok={(patch.isSuccess || train.isSuccess) ? 'Saved.' : null} />
                </>
              )}
            </CardBody>
          </Card>
          <AiServerCard canEdit={canEdit} />
          {canEdit && <InstallOnServer />}
          {canEdit && <StoresCard />}
        </div>
        <div className="space-y-4 min-w-0">
          <Card>
            <CardTitle title="Agent profile" sub="Who the agent is and how it talks and understands. Preview shows the effect on a stored reply before you save." />
            <CardBody><AgentSettingsForm canEdit={canEdit} /></CardBody>
          </Card>
          {session?.user.tenant_id && (
            <Card>
              <CardTitle title="My Playground defaults" sub="Saved in this browser for this store. Each Playground run starts from them." />
              <CardBody><PlaygroundSettings key={session.user.tenant_id} store={session.user.tenant_id} canPickModels={can(session.user.role, 'models.override')} /></CardBody>
            </Card>
          )}
        </div>
      </div>
    </Page>
  );
}

/** Install from Ollama, under the AI server: the installed list comes from the role pickers' list. */
function InstallOnServer() {
  const roles = useQuery({ queryKey: ['model-roles'], queryFn: ({ signal }) => modelRolesApi.list(signal) });
  const installed = [...(roles.data?.options.chat ?? []), ...(roles.data?.options.embed ?? [])]
    .filter((o) => o.installed).map((o) => o.model_name);
  return <InstallModel installed={[...new Set(installed)].sort()} />;
}
