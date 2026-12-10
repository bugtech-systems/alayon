'use client';
// The store's live agent, from the Playground: on/off, auto-reply, Train Mode, and the agent
// profile (who it is, how it talks). Changes apply to every channel, not just this Playground.
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { UserRoundCog } from 'lucide-react';
import { settingsApi, type AgentSettings } from '@/lib/api/studio';
import { Button } from '@/components/ui/Button';
import { Select } from '@/components/ui/Select';
import { Sheet } from '@/components/ui/Sheet';
import { Switch } from '@/components/ui/Switch';
import { FormStatus } from '@/components/ui/State';
import { AgentSettingsForm, useAgentSettings } from './AgentSettingsForm';

const TRAIN_MODES = [
  { key: 'off', label: 'Off', help: 'Only approved intents and memory.' },
  { key: 'guided', label: 'Guided', help: 'New kinds of questions wait for a person to approve the reply.' },
  { key: 'free', label: 'Free', help: 'Replies on its own; weak matches become proposals in Review.' },
] as const;
type TrainMode = (typeof TRAIN_MODES)[number]['key'];

export function AgentControls({ canEdit, showProfile = true }: { canEdit: boolean; showProfile?: boolean }) {
  const qc = useQueryClient();
  const settings = useAgentSettings();
  const [profileOpen, setProfileOpen] = useState(false);
  const s = settings.data ?? {};
  const done = () => qc.invalidateQueries({ queryKey: ['agent-settings'] });
  const patch = useMutation({ mutationFn: (body: Partial<AgentSettings>) => settingsApi.patch(body), onSuccess: done });
  const train = useMutation({ mutationFn: (m: TrainMode) => settingsApi.trainMode(m), onSuccess: done });
  const busy = !canEdit || settings.isLoading || patch.isPending || train.isPending;
  const trainMode = (s.train_mode ?? 'off') as TrainMode;

  return (
    <section aria-labelledby="pg-agent" className="space-y-2">
      <h2 id="pg-agent" className="micro">Live agent</h2>
      <p className="text-[11px] text-muted-2">
        {canEdit ? 'These apply to every channel of this store, not only the Playground.' : 'Only owners and managers can change these.'}
      </p>
      <div className="divide-y divide-border rounded-lg border border-border px-3">
        <Switch label="Agent on" help="Off: customer messages wait for staff." checked={s.enabled !== false} disabled={busy} onChange={(v) => patch.mutate({ enabled: v })} />
        <Switch label="Reply automatically" help="Off: the agent drafts, staff send." checked={s.auto_respond !== false} disabled={busy} onChange={(v) => patch.mutate({ auto_respond: v })} />
      </div>
      <div>
        <label htmlFor="pg-train-mode" className="text-xs text-muted">Train Mode</label>
        <Select id="pg-train-mode" className="h-8 text-xs mt-1" value={trainMode} disabled={busy} onChange={(e) => train.mutate(e.target.value as TrainMode)}>
          {TRAIN_MODES.map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}
        </Select>
        <p className="text-[11px] text-muted-2 mt-1">{TRAIN_MODES.find((m) => m.key === trainMode)?.help}</p>
      </div>
      <FormStatus error={patch.error ?? train.error ?? (settings.isError ? 'The agent settings did not load. They keep their saved values.' : null)} ok={(patch.isSuccess || train.isSuccess) ? 'Saved.' : null} />
      {showProfile && <Button size="sm" variant="secondary" className="w-full" onClick={() => setProfileOpen(true)}>
        <UserRoundCog size={14} /> Agent profile
      </Button>}
      <Sheet open={profileOpen} onClose={() => setProfileOpen(false)} wide title="Agent profile"
        description="Who the agent is and how it talks and understands. Preview shows the effect on a stored reply before you save.">
        <AgentSettingsForm canEdit={canEdit} onSaved={() => setProfileOpen(false)} />
      </Sheet>
    </section>
  );
}
