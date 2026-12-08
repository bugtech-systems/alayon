'use client';
// Settings → Stores (owners and managers): copy intents and approved examples from one
// store to another, and save the open store as the template new stores of its business
// type start from. Switching stores is the store switcher's job, not this card's.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, LayoutTemplate } from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthProvider';
import { storesApi } from '@/lib/api/studio';
import { ApiError } from '@/lib/api/client';
import { dateTime } from '@/lib/format';
import { businessTypeLabel } from '@/components/layout/StoreSwitcher';
import { Card, CardBody, CardTitle } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Select } from '@/components/ui/Select';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';

export function StoresCard() {
  const { session } = useAuth();
  const qc = useQueryClient();
  const overview = useQuery({ queryKey: ['stores-overview'], queryFn: () => storesApi.overview() });
  const templates = useQuery({ queryKey: ['store-templates'], queryFn: () => storesApi.templates() });
  const managed = (overview.data?.stores ?? []).filter((s) => ['owner', 'manager'].includes(s.role));
  const current = managed.find((s) => s.tenant_id === session?.user.tenant_id) ?? null;

  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [intents, setIntents] = useState(true);
  const [training, setTraining] = useState(true);
  const [sure, setSure] = useState(false);
  const src = from || current?.tenant_id || '';

  const copy = useMutation({
    mutationFn: () => storesApi.copy({ from_tenant: src, to_tenant: to, intents: intents ? 'all' : undefined, training }),
    onSuccess: () => { setSure(false); void qc.invalidateQueries({ queryKey: ['stores-overview'] }); },
  });
  const tpl = useMutation({
    mutationFn: (replace: boolean) => storesApi.saveTemplate(current!.tenant_id, replace),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['store-templates'] }),
  });
  const tplExists = tpl.error instanceof ApiError && tpl.error.status === 409;
  const mine = templates.data?.templates.find((t) => t.business_type === current?.business_type);
  const name = (id: string) => managed.find((s) => s.tenant_id === id)?.name ?? id;

  return (
    <Card>
      <CardTitle title="Stores" sub="Share what one store's agent has learned with your other stores." />
      <CardBody className="space-y-5">
        {overview.isLoading ? <Loading /> : overview.isError ? <LoadError what="your stores" error={overview.error} onRetry={() => overview.refetch()} className="p-0" /> : (
          <>
            <section className="space-y-3" aria-label="Copy training">
              <h3 className="text-sm font-medium">Copy training</h3>
              {managed.length < 2 ? <p className="text-xs text-muted">You manage one store, so there is nothing to copy to.</p> : (
                <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (sure) copy.mutate(); else setSure(true); }}>
                  <div className="grid gap-2">
                    <label className="space-y-1 text-xs text-muted">From
                      <Select value={src} onChange={(e) => { setFrom(e.target.value); setSure(false); }}>
                        {managed.map((s) => <option key={s.tenant_id} value={s.tenant_id}>{s.name}</option>)}
                      </Select>
                    </label>
                    <label className="space-y-1 text-xs text-muted">To
                      <Select value={to} onChange={(e) => { setTo(e.target.value); setSure(false); }}>
                        <option value="">Pick a store</option>
                        {managed.filter((s) => s.tenant_id !== src).map((s) => <option key={s.tenant_id} value={s.tenant_id}>{s.name}</option>)}
                      </Select>
                    </label>
                  </div>
                  <div className="flex flex-wrap gap-4 text-sm">
                    <label className="flex items-center gap-1.5"><input type="checkbox" className="accent-brand-500" checked={intents} onChange={(e) => { setIntents(e.target.checked); setSure(false); }} /> All intents</label>
                    <label className="flex items-center gap-1.5"><input type="checkbox" className="accent-brand-500" checked={training} onChange={(e) => { setTraining(e.target.checked); setSure(false); }} /> Approved examples</label>
                  </div>
                  {sure && <p role="alert" className="text-xs text-warning">This changes the agent of {name(to)}: intents with the same name get a new version. Press again to confirm.</p>}
                  <FormStatus error={copy.error} ok={copy.data ? `Copied: ${copy.data.intents_created} intents added, ${copy.data.intents_updated} updated, ${copy.data.training_added} examples added (${copy.data.training_skipped} already there).` : null} />
                  <Button type="submit" size="sm" disabled={!src || !to || src === to || (!intents && !training) || copy.isPending}>
                    <Copy size={13} /> {copy.isPending ? 'Copying…' : sure ? 'Copy now' : 'Copy'}
                  </Button>
                </form>
              )}
            </section>

            <section className="space-y-2 border-t border-border pt-4" aria-label="Business template">
              <h3 className="text-sm font-medium">Business template</h3>
              {!current ? <p className="text-xs text-muted">Only an owner or manager of the open store can save it as a template.</p>
                : !current.business_type ? <p className="text-xs text-muted">The POS has no business type for this store, so it cannot be a template.</p> : (
                  <>
                    <p className="text-xs text-muted">
                      New {businessTypeLabel(current.business_type)?.toLowerCase() ?? 'stores'} stores start from this template: settings, intents, approved examples and procedures.
                      {templates.isLoading ? '' : mine ? ` Current template saved ${dateTime(mine.saved_at)}${mine.saved_from ? ` from ${name(mine.saved_from)}` : ''}.` : ' There is no template for this business type yet.'}
                    </p>
                    <FormStatus error={tplExists ? null : tpl.error} ok={tpl.isSuccess ? `Saved ${current.name} as the ${businessTypeLabel(current.business_type)} template.` : null} />
                    {tplExists && <p role="alert" className="text-xs text-warning">A template for this business type exists. Replace it with {current.name}?</p>}
                    <div className="flex flex-wrap gap-2">
                      {tplExists
                        ? <><Button size="sm" onClick={() => tpl.mutate(true)} disabled={tpl.isPending}>Replace template</Button><Button size="sm" variant="ghost" onClick={() => tpl.reset()}>Keep the old one</Button></>
                        : <Button size="sm" variant="secondary" onClick={() => tpl.mutate(false)} disabled={tpl.isPending}><LayoutTemplate size={13} /> {tpl.isPending ? 'Saving…' : `Save ${current.name} as template`}</Button>}
                    </div>
                  </>
                )}
            </section>
          </>
        )}
      </CardBody>
    </Card>
  );
}
