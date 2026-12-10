'use client';
// Left column of the Playground: who the agent talks to, which AI mode it runs in, and the
// store's live agent switches and profile.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { RotateCcw, Search, UserRound, X } from 'lucide-react';
import { AI_MODES, playground, type AiMode, type PosCustomer } from '@/lib/api/turns';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { cn } from '@/lib/cn';
import { AgentControls } from './AgentControls';

export type RunConfig = {
  mode: AiMode;
  customer: PosCustomer | null;
  skipTools: boolean;
  temperature: number | null;
  classifyModel: string;
  composeModel: string;
};

export const DEFAULT_RUN: RunConfig = { mode: 'open', customer: null, skipTools: false, temperature: null, classifyModel: '', composeModel: '' };

export function RunSetup({
  value, onChange, sessionId, onNewSession, onReset, busy, canPickModels, canEditAgent,
}: {
  value: RunConfig;
  onChange: (v: RunConfig) => void;
  sessionId: string | null;
  onNewSession: () => void;
  onReset: () => void;
  busy: boolean;
  canPickModels: boolean;
  canEditAgent: boolean;
}) {
  const set = (patch: Partial<RunConfig>) => onChange({ ...value, ...patch });
  return (
    <div className="p-4 space-y-6 text-sm">
      <CustomerPicker value={value.customer} onChange={(customer) => set({ customer })} locked={Boolean(sessionId)} />

      <section className="space-y-2">
        <h2 className="micro">Session</h2>
        <div className="text-[11px] text-muted-2 font-mono break-all">{sessionId ?? 'New session on the first message'}</div>
        <div className="flex gap-2">
          <Button size="sm" variant="secondary" onClick={onNewSession} disabled={busy}>New session</Button>
          <Button size="sm" variant="ghost" onClick={onReset} disabled={busy || !sessionId} title="Clear intents, slots and any pending confirmation">
            <RotateCcw size={13} /> Reset state
          </Button>
        </div>
      </section>

      <RunOptions value={value} onChange={onChange} canPickModels={canPickModels} />
      <p className="text-[11px] text-muted-2 -mt-3">The mode and options are remembered for this store in this browser.</p>

      <AgentControls canEdit={canEditAgent} />
    </div>
  );
}

function CustomerPicker({ value, onChange, locked }: { value: PosCustomer | null; onChange: (c: PosCustomer | null) => void; locked: boolean }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const list = useQuery({
    queryKey: ['pg-customers', q],
    queryFn: () => playground.customers(q),
    enabled: open,
    staleTime: 30_000,
  });
  return (
    <section aria-labelledby="pg-customer" className="space-y-2">
      <h2 id="pg-customer" className="micro">Customer</h2>
      {value ? (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-surface-2 px-3 py-2">
          <UserRound size={14} className="text-muted shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium truncate">{value.first_name || 'Customer'}</div>
            <div className="text-[11px] text-muted-2 font-mono">{value.phone}</div>
          </div>
          {!locked && (
            <button type="button" aria-label="Clear customer" onClick={() => onChange(null)} className="text-muted hover:text-foreground"><X size={14} /></button>
          )}
        </div>
      ) : (
        <div className="text-[11px] text-muted-2">No customer: the agent treats the chat as an unknown number.</div>
      )}
      {locked ? (
        <p className="text-[11px] text-muted-2">Start a new session to change the customer.</p>
      ) : (
        <div className="relative">
          <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-2" aria-hidden />
          <label htmlFor="pg-customer-search" className="sr-only">Search POS customers</label>
          <Input id="pg-customer-search" className="pl-8 h-8 text-xs" placeholder="Search POS customers" value={q}
            onFocus={() => setOpen(true)} onChange={(e) => { setQ(e.target.value); setOpen(true); }} />
          {open && (
            <ul className="absolute z-10 mt-1 w-full max-h-64 overflow-y-auto rounded-lg border border-border bg-surface shadow-[var(--shadow-2)]" role="listbox" aria-label="POS customers">
              {list.isLoading && <li className="px-3 py-2 text-xs text-muted">Loading…</li>}
              {list.isError && <li className="px-3 py-2 text-xs text-danger">Could not load customers</li>}
              {list.data?.customers.length === 0 && <li className="px-3 py-2 text-xs text-muted">No match</li>}
              {list.data?.customers.map((c) => (
                <li key={c.id} role="option" aria-selected={false}>
                  <button type="button" className="w-full text-left px-3 py-2 hover:bg-surface-2"
                    onClick={() => { onChange(c); setOpen(false); setQ(''); }}>
                    <div className="text-xs font-medium truncate">{c.first_name || 'Customer'}</div>
                    <div className="text-[11px] text-muted-2 flex gap-2">
                      <span className="font-mono">{c.phone ?? 'no phone'}</span>
                      {c.session_count > 0 && <span>{c.session_count} sessions</span>}
                    </div>
                  </button>
                </li>
              ))}
              <li><button type="button" className="w-full text-left px-3 py-1.5 text-[11px] text-muted hover:bg-surface-2" onClick={() => setOpen(false)}>Close</button></li>
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

function ModelPickers({ value, onChange }: { value: RunConfig; onChange: (p: Partial<RunConfig>) => void }) {
  const models = useQuery({ queryKey: ['pg-models'], queryFn: playground.models, staleTime: 300_000 });
  const opts = (models.data?.models || []).filter((m) => m.is_active);
  const pick = (id: string, label: string, v: string, k: 'classifyModel' | 'composeModel') => (
    <div>
      <label htmlFor={id} className="text-xs text-muted">{label}</label>
      <Select id={id} className="h-8 text-xs mt-1" value={v} onChange={(e) => onChange({ [k]: e.target.value })}>
        <option value="">Intent default</option>
        {opts.map((m) => <option key={m.id} value={m.name}>{m.name} ({m.model_name})</option>)}
      </Select>
    </div>
  );
  return (
    <div className="space-y-2">
      {pick('m-classify', 'Classify model', value.classifyModel, 'classifyModel')}
      {pick('m-compose', 'Compose model', value.composeModel, 'composeModel')}
      <p className="text-[11px] text-muted-2">Owners and managers only. Applies to this Playground turn, not the live agent.</p>
    </div>
  );
}

export function RunOptions({ value, onChange, canPickModels }: {
  value: RunConfig;
  onChange: (value: RunConfig) => void;
  canPickModels: boolean;
}) {
  const set = (patch: Partial<RunConfig>) => onChange({ ...value, ...patch });
  return <div className="space-y-4">
      <section aria-labelledby="ai-mode">
        <h2 id="ai-mode" className="micro mb-2">AI mode</h2>
        <div role="radiogroup" aria-labelledby="ai-mode" className="space-y-1.5">
          {(Object.keys(AI_MODES) as AiMode[]).map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={value.mode === m}
              onClick={() => set({ mode: m })}
              className={cn(
                'w-full text-left rounded-lg border px-3 py-2 transition-colors',
                value.mode === m ? 'border-brand-400/60 bg-brand-500/10' : 'border-border hover:border-border-2 hover:bg-surface-2',
              )}
            >
              <div className="text-sm font-medium">{AI_MODES[m].label}</div>
              <div className="text-[11px] text-muted leading-snug">{AI_MODES[m].help}</div>
            </button>
          ))}
        </div>
      </section>

      <section aria-labelledby="run-options" className="space-y-3">
        <h2 id="run-options" className="micro">Options</h2>
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={value.skipTools} onChange={(e) => set({ skipTools: e.target.checked })} />
          Skip tools (no POS calls)
        </label>
        {value.mode !== 'strict' && (
          <div>
            <label htmlFor="temp" className="text-xs text-muted flex justify-between">
              <span>Temperature</span><span className="tnum">{value.temperature ?? 'default'}</span>
            </label>
            <input id="temp" type="range" min={0} max={1} step={0.05} className="w-full"
              value={value.temperature ?? 0.15} onChange={(e) => set({ temperature: Number(e.target.value) })} />
            {value.temperature != null && (
              <button type="button" className="text-[11px] text-brand-300 hover:underline" onClick={() => set({ temperature: null })}>Use the intent&apos;s default</button>
            )}
          </div>
        )}
        {canPickModels && <ModelPickers value={value} onChange={set} />}
      </section>

  </div>;
}
