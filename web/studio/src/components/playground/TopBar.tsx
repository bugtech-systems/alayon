'use client';
// The Playground's one bar: which conversation (pick a recent one or start a new one), the AI
// mode, and the agent button, which opens the profile, the live switches and the test options.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { MessageSquarePlus, PanelRight, RotateCcw, UserRoundCog } from 'lucide-react';
import { AI_MODES, type AiMode } from '@/lib/api/turns';
import { review } from '@/lib/api/review';
import { Button } from '@/components/ui/Button';
import { Select } from '@/components/ui/Select';
import { Sheet } from '@/components/ui/Sheet';
import { Tabs } from '@/components/ui/Tabs';
import { cn } from '@/lib/cn';
import { AgentControls } from './AgentControls';
import { AgentSettingsForm } from './AgentSettingsForm';
import { CustomerPicker, RunOptions, type RunConfig } from './RunSetup';

type SheetTab = 'profile' | 'agent' | 'test';

const short = (t: string | null, n = 42) => (!t ? 'Conversation' : t.length > n ? `${t.slice(0, n - 1)}…` : t);
const when = (ms: number) => {
  const d = new Date(ms);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
};

export function TopBar({
  run, setRun, sessionId, onPickSession, onNewSession, onReset, busy, canPickModels, canEditAgent, onDetails, detailsOpen, version,
}: {
  run: RunConfig; setRun: (r: RunConfig) => void;
  sessionId: string | null; onPickSession: (id: string) => void; onNewSession: () => void; onReset: () => void;
  busy: boolean; canPickModels: boolean; canEditAgent: boolean;
  onDetails: () => void; detailsOpen: boolean;
  /** Changes after each turn, so the session list picks up a new conversation. */
  version: number;
}) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<SheetTab>('profile');
  const sessions = useQuery({
    queryKey: ['pg-sessions', version],
    queryFn: ({ signal }) => review.sessions(signal, 'playground'),
    staleTime: 15_000,
  });
  const rows = sessions.data?.rows ?? [];
  const known = !sessionId || rows.some((r) => r.id === sessionId);

  return (
    <div className="flex flex-wrap items-center gap-2 px-3 sm:px-4 py-2 border-b border-border/80 bg-surface/60">
      <div className="flex items-center gap-1.5 min-w-0 flex-1 basis-56">
        <label htmlFor="pg-session" className="sr-only">Conversation</label>
        <Select id="pg-session" className="h-9 text-xs min-w-0" value={sessionId ?? ''} disabled={busy}
          onChange={(e) => (e.target.value ? onPickSession(e.target.value) : onNewSession())}>
          <option value="">New conversation</option>
          {!known && sessionId && <option value={sessionId}>Current conversation</option>}
          {rows.map((r) => <option key={r.id} value={r.id}>{short(r.first_message)} · {r.turns} turn{r.turns === 1 ? '' : 's'} · {when(r.last_at)}</option>)}
        </Select>
        <Button size="sm" variant="secondary" className="h-9 shrink-0" onClick={onNewSession} disabled={busy || !sessionId} title="Start a new conversation">
          <MessageSquarePlus size={15} /><span className="hidden sm:inline">New</span>
        </Button>
      </div>

      <div role="radiogroup" aria-label="AI mode" className="order-last sm:order-none w-full sm:w-auto flex rounded-lg border border-border bg-surface-2 p-0.5">
        {(Object.keys(AI_MODES) as AiMode[]).map((m) => (
          <button key={m} type="button" role="radio" aria-checked={run.mode === m} title={AI_MODES[m].help}
            onClick={() => setRun({ ...run, mode: m })}
            className={cn('flex-1 sm:flex-none rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
              run.mode === m ? 'bg-brand-500/25 text-foreground ring-1 ring-brand-400/50' : 'text-muted hover:text-foreground')}>
            {AI_MODES[m].label}
          </button>
        ))}
      </div>

      <div className="flex items-center gap-1">
        <Button size="sm" variant="ghost" className="lg:hidden h-9" onClick={onDetails} aria-expanded={detailsOpen} title="Turn details">
          <PanelRight size={16} /><span className="sr-only">Turn details</span>
        </Button>
        <Button size="sm" variant="ghost" className="h-9" onClick={() => setOpen(true)} title="Agent profile and test options" aria-haspopup="dialog">
          <UserRoundCog size={17} /><span className="sr-only">Agent profile and test options</span>
          {(run.customer || run.skipTools) && <span className="size-1.5 rounded-full bg-brand-400" aria-hidden />}
        </Button>
      </div>

      <Sheet open={open} onClose={() => setOpen(false)} wide title="Agent"
        description="Who the agent is and how it talks, the live switches for this store, and the options for this test.">
        <Tabs<SheetTab> value={tab} onChange={setTab} tabs={[
          { key: 'profile', label: 'Profile' },
          { key: 'agent', label: 'Live agent' },
          { key: 'test', label: 'Test options' },
        ]}>
          <div className="pt-4">
            {tab === 'profile' && <AgentSettingsForm canEdit={canEditAgent} onSaved={() => setOpen(false)} />}
            {tab === 'agent' && <AgentControls canEdit={canEditAgent} showProfile={false} />}
            {tab === 'test' && (
              <div className="space-y-6 text-sm">
                <CustomerPicker value={run.customer} onChange={(customer) => setRun({ ...run, customer })} locked={Boolean(sessionId)} />
                <RunOptions value={run} onChange={setRun} canPickModels={canPickModels} hideMode />
                <section className="space-y-2">
                  <h2 className="micro">This conversation</h2>
                  <p className="text-[11px] text-muted-2 font-mono break-all">{sessionId ?? 'Starts with the first message'}</p>
                  <Button size="sm" variant="secondary" onClick={() => { onReset(); setOpen(false); }} disabled={busy || !sessionId}
                    title="Clear intents, slots and any pending confirmation">
                    <RotateCcw size={13} /> Reset its state
                  </Button>
                </section>
                <p className="text-[11px] text-muted-2">The mode and options are remembered for this store in this browser.</p>
              </div>
            )}
          </div>
        </Tabs>
      </Sheet>
    </div>
  );
}
