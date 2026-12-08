'use client';
// Stores: every POS store on the account with its agent's health for the last 7 days,
// a way to open it, and copying intents and approved memory from one store to another.
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Copy } from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthProvider';
import { homeFor } from '@/lib/auth/roles';
import { Page, PageHeader } from '@/components/layout/Page';
import { Card, CardBody, CardHeader } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Select } from '@/components/ui/Select';
import { Empty } from '@/components/ui/Empty';
import { businessTypeLabel } from '@/components/layout/StoreSwitcher';
import { storesApi, type StoreOverview } from '@/lib/api/studio';
import { ApiError } from '@/lib/api/client';

const pct = (v: number | null | undefined) => (v == null ? '—' : `${v}%`);

function Stat({ label, value }: { label: string; value: React.ReactNode }) {
  return <div><dt className="text-[11px] text-muted">{label}</dt><dd className="text-sm font-semibold">{value}</dd></div>;
}

function StoreCard({ s, onOpen, busy }: { s: StoreOverview; onOpen: () => void; busy: boolean }) {
  const t = s.last_7_days;
  return (
    <Card className={s.current ? 'border-brand-500/60' : undefined}>
      <CardHeader className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold truncate">{s.name}</h2>
          <p className="text-xs text-muted">{businessTypeLabel(s.business_type) ?? 'Store'} · you are {s.role}</p>
        </div>
        {s.current ? <Badge tone="brand">open now</Badge> : <Button size="sm" variant="secondary" onClick={onOpen} disabled={busy}>{busy ? 'Opening…' : 'Open'} <ArrowRight size={13} /></Button>}
      </CardHeader>
      <CardBody className="space-y-3">
        <div className="flex flex-wrap gap-1.5">
          {s.agent.enabled === false ? <Badge tone="red">agent off</Badge> : s.agent.enabled == null ? <Badge tone="yellow">no agent yet</Badge> : <Badge tone="green">agent on</Badge>}
          {s.agent.train_mode && s.agent.train_mode !== 'off' && <Badge tone="purple">train mode {s.agent.train_mode}</Badge>}
          {s.template_tenant && <Badge>from template</Badge>}
        </div>
        <dl className="grid grid-cols-3 gap-3">
          <Stat label="Active intents" value={s.intents?.active ?? 0} />
          <Stat label="Approved examples" value={s.training?.active ?? 0} />
          <Stat label="Turns (7 days)" value={t.turns} />
          <Stat label="Fallback rate" value={pct(t.fallback_rate)} />
          <Stat label="Median reply" value={t.p50_ms == null ? '—' : `${(t.p50_ms / 1000).toFixed(1)} s`} />
          <Stat label="Last scenario run" value={s.last_scenario_run ? pct(s.last_scenario_run.pass_rate) : '—'} />
        </dl>
      </CardBody>
    </Card>
  );
}

function CopyPanel({ stores }: { stores: StoreOverview[] }) {
  const qc = useQueryClient();
  const managed = stores.filter((s) => ['owner', 'manager'].includes(s.role));
  const [from, setFrom] = useState(managed.find((s) => s.current)?.tenant_id ?? managed[0]?.tenant_id ?? '');
  const [to, setTo] = useState(managed.find((s) => !s.current)?.tenant_id ?? '');
  const [intents, setIntents] = useState(true);
  const [training, setTraining] = useState(true);
  const [sure, setSure] = useState(false);
  const copy = useMutation({
    mutationFn: () => storesApi.copy({ from_tenant: from, to_tenant: to, intents: intents ? 'all' : undefined, training }),
    onSuccess: () => { setSure(false); void qc.invalidateQueries({ queryKey: ['stores-overview'] }); },
  });
  if (managed.length < 2) return null;
  const name = (id: string) => stores.find((s) => s.tenant_id === id)?.name ?? id;
  return (
    <Card>
      <CardHeader><h2 className="text-sm font-semibold">Copy training between stores</h2><p className="text-xs text-muted">Intents with the same name are updated as a new version; approved examples are added once.</p></CardHeader>
      <CardBody>
        <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (sure) copy.mutate(); else setSure(true); }}>
          <div className="grid sm:grid-cols-[1fr_auto_1fr] items-end gap-2">
            <label className="space-y-1 text-xs text-muted">From
              <Select value={from} onChange={(e) => { setFrom(e.target.value); setSure(false); }}>{managed.map((s) => <option key={s.tenant_id} value={s.tenant_id}>{s.name}</option>)}</Select>
            </label>
            <ArrowRight size={16} className="mb-2.5 text-muted hidden sm:block" aria-hidden />
            <label className="space-y-1 text-xs text-muted">To
              <Select value={to} onChange={(e) => { setTo(e.target.value); setSure(false); }}>
                <option value="">Pick a store</option>
                {managed.filter((s) => s.tenant_id !== from).map((s) => <option key={s.tenant_id} value={s.tenant_id}>{s.name}</option>)}
              </Select>
            </label>
          </div>
          <div className="flex flex-wrap gap-4 text-sm">
            <label className="flex items-center gap-1.5"><input type="checkbox" checked={intents} onChange={(e) => { setIntents(e.target.checked); setSure(false); }} /> All intents</label>
            <label className="flex items-center gap-1.5"><input type="checkbox" checked={training} onChange={(e) => { setTraining(e.target.checked); setSure(false); }} /> Approved examples</label>
          </div>
          {sure && <p role="alert" className="text-xs text-warning">This changes the agent of {name(to)}. Press Copy again to confirm.</p>}
          {copy.isError && <p role="alert" className="text-xs text-danger">{copy.error instanceof ApiError ? copy.error.message : 'Could not copy'}</p>}
          {copy.data && <p role="status" className="text-xs text-success">Copied: {copy.data.intents_created} intents added, {copy.data.intents_updated} updated, {copy.data.training_added} examples added ({copy.data.training_skipped} already there).</p>}
          <Button type="submit" disabled={!from || !to || from === to || (!intents && !training) || copy.isPending}><Copy size={14} /> {copy.isPending ? 'Copying…' : sure ? 'Copy now' : 'Copy'}</Button>
        </form>
      </CardBody>
    </Card>
  );
}

export default function StoresPage() {
  const { session, switchStore } = useAuth();
  const router = useRouter();
  const qc = useQueryClient();
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const overview = useQuery({ queryKey: ['stores-overview'], queryFn: () => storesApi.overview() });
  const stores = overview.data?.stores ?? [];
  // The session's store list dates from sign-in; an agent started since then is only in the overview.
  const withAgent = new Set(stores.flatMap((s) => [s.tenant_id, s.pos_store_id].filter(Boolean) as string[]));
  const noAgent = (session?.stores ?? []).filter((p) => p.ai_role !== 'rider' && !(p.tenant_id && withAgent.has(p.tenant_id)) && !(p.id && withAgent.has(p.id)));

  async function open(tenantId: string | null | undefined, posId?: string | null) {
    const store = session?.stores.find((p) => (tenantId && p.tenant_id === tenantId) || (posId && p.id === posId));
    if (!store) { setError('That store is not on your POS account any more. Sign in again.'); return; }
    setOpening(tenantId ?? posId ?? null);
    setError(null);
    try {
      const s = await switchStore(store);
      qc.clear();
      router.replace(homeFor(s.user.role));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'Could not open that store');
    } finally { setOpening(null); }
  }

  return (
    <Page>
      <PageHeader title="Stores" description="Every store on your POS account has its own agent, intents and memory." />
      {error && <p role="alert" className="mb-3 text-sm text-danger">{error}</p>}
      {overview.isLoading ? <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">{[0, 1, 2].map((i) => <div key={i} className="skeleton h-56" />)}</div>
        : overview.isError ? <div role="alert" className="text-sm text-danger space-y-2"><p>Could not load the stores.</p><Button size="sm" variant="secondary" onClick={() => overview.refetch()}>Retry</Button></div>
        : stores.length === 0 ? <Empty title="No stores" description="Your POS account has no stores with an agent." />
        : (
          <div className="space-y-4">
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {stores.map((s) => <StoreCard key={s.tenant_id} s={s} busy={opening === s.tenant_id} onOpen={() => open(s.tenant_id, s.pos_store_id)} />)}
            </div>
            {noAgent.length > 0 && (
              <Card>
                <CardHeader><h2 className="text-sm font-semibold">Stores without an agent yet</h2><p className="text-xs text-muted">Opening one starts its agent from the template for its business type.</p></CardHeader>
                <ul className="divide-y divide-border">
                  {noAgent.map((p) => (
                    <li key={p.id ?? p.name} className="px-4 py-2.5 flex items-center gap-2 text-sm">
                      <span className="flex-1">{p.name} <span className="text-xs text-muted">{businessTypeLabel(p.type)}{p.active === false ? ' · inactive in POS' : ''}</span></span>
                      <Button size="sm" variant="secondary" disabled={Boolean(opening)} onClick={() => open(p.tenant_id, p.id)}>Start agent</Button>
                    </li>
                  ))}
                </ul>
              </Card>
            )}
            <CopyPanel stores={stores} />
            <p className="text-xs text-muted">Compare how each store does over time in <Link className="underline" href="/reports">Reports</Link>.</p>
          </div>
        )}
    </Page>
  );
}
