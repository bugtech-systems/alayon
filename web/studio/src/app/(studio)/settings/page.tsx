'use client';
// Settings: the open store's agent switches (on/off, auto-reply, Train Mode, default
// model) and how it talks (the same form the Playground's "Customize agent" opens).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can } from '@/lib/auth/roles';
import { Page, PageHeader } from '@/components/layout/Page';
import { Card, CardBody, CardHeader } from '@/components/ui/Card';
import { Select } from '@/components/ui/Select';
import { Button } from '@/components/ui/Button';
import { AgentSettingsForm, useAgentSettings } from '@/components/settings/AgentSettingsForm';
import { modelsApi, settingsApi, type AgentSettings } from '@/lib/api/studio';
import { ApiError } from '@/lib/api/client';

const TRAIN_MODES = [
  { key: 'off', label: 'Off', help: 'The agent only uses approved intents and memory.' },
  { key: 'guided', label: 'Guided', help: 'Replies to new kinds of questions wait for a person to approve them.' },
  { key: 'free', label: 'Free', help: 'The agent replies on its own and turns weak matches into proposals for review.' },
] as const;

function Toggle({ label, help, checked, disabled, onChange }: { label: string; help: string; checked: boolean; disabled?: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-start justify-between gap-4 py-3">
      <span><span className="block text-sm font-medium">{label}</span><span className="block text-xs text-muted">{help}</span></span>
      <input type="checkbox" role="switch" className="mt-1 h-4 w-4 accent-brand-500" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
    </label>
  );
}

export default function SettingsPage() {
  const { session, currentStore } = useAuth();
  const canEdit = can(session?.user.role, 'system.manage');
  const qc = useQueryClient();
  const settings = useAgentSettings();
  const models = useQuery({ queryKey: ['models-detailed'], queryFn: ({ signal }) => modelsApi.list(signal) });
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
  const chatModels = (models.data?.models ?? []).filter((m) => m.role !== 'embed' && m.is_active);
  const trainMode = (s.train_mode ?? 'off') as (typeof TRAIN_MODES)[number]['key'];

  return (
    <Page>
      <PageHeader title="Settings" description={`The agent for ${currentStore?.name ?? 'this store'}. Every store has its own settings.`} />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
        <Card>
          <CardHeader><h2 className="text-sm font-semibold">Agent</h2></CardHeader>
          <CardBody className="space-y-1">
            {settings.isLoading ? <div className="skeleton h-40" /> : settings.isError ? (
              <div role="alert" className="text-sm text-danger space-y-2"><p>Could not load the settings.</p><Button size="sm" variant="secondary" onClick={() => settings.refetch()}>Retry</Button></div>
            ) : (
              <>
                {!canEdit && <p className="text-xs text-muted pb-2">Only owners and admins can change these.</p>}
                <div className="divide-y divide-border">
                  <Toggle label="Agent on" help="When off, customer messages wait for staff." checked={s.enabled !== false} disabled={busy} onChange={(v) => patch.mutate({ enabled: v })} />
                  <Toggle label="Reply automatically" help="When off, the agent drafts replies for staff to send." checked={s.auto_respond !== false} disabled={busy} onChange={(v) => patch.mutate({ auto_respond: v })} />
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
                <div className="pt-4 space-y-1.5">
                  <label htmlFor="default-model" className="block text-sm font-medium">Default model</label>
                  <Select id="default-model" value={s.default_model ?? ''} disabled={busy || models.isLoading} onChange={(e) => patch.mutate({ default_model: e.target.value || null })}>
                    <option value="">Server default</option>
                    {chatModels.map((m) => <option key={m.id} value={m.model_name ?? m.name}>{m.name}{m.installed === false ? ' (not installed)' : ''}</option>)}
                  </Select>
                  <p className="text-xs text-muted-2">Intents can still pick their own model.</p>
                </div>
                {err && <p role="alert" className="text-xs text-danger pt-2">{err instanceof ApiError ? err.message : 'Could not save'}</p>}
                {(patch.isSuccess || train.isSuccess) && !err && <p role="status" className="text-xs text-success pt-2">Saved.</p>}
              </>
            )}
          </CardBody>
        </Card>
        <Card>
          <CardHeader><h2 className="text-sm font-semibold">How the agent replies</h2></CardHeader>
          <CardBody><AgentSettingsForm canEdit={canEdit} /></CardBody>
        </Card>
      </div>
    </Page>
  );
}
