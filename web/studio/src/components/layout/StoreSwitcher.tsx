'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { ChevronsUpDown, Loader2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from '@/lib/auth/AuthProvider';
import { homeFor } from '@/lib/auth/roles';
import { cn } from '@/lib/cn';
import type { Store } from '@/lib/api/schemas';

const TYPE_LABEL: Record<string, string> = {
  WATER_REFILLING: 'Water refilling', LPG_REFILLING: 'LPG refilling', LAUNDRY: 'Laundry', RETAIL: 'Retail',
  PHARMACY: 'Pharmacy', RESTAURANT: 'Restaurant', WHOLESALE: 'Wholesale', SERVICES: 'Services',
};
export const businessTypeLabel = (t?: string | null) => (t ? TYPE_LABEL[t] ?? t : null);

/** Opens another POS store on the user's account. Each store has its own agent. */
export function StoreSwitcher({ collapsed }: { collapsed?: boolean }) {
  const { session, currentStore, switchStore } = useAuth();
  const router = useRouter();
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!session) return null;

  const stores = session.stores;
  const keyOf = (s: Store) => s.id ?? s.tenant_id ?? '';
  const currentKey = currentStore ? keyOf(currentStore) : '';
  // The open store is always listed, even when the POS marks it inactive: otherwise the
  // select shows its first option as if that store were open (the demo water store is inactive).
  const usable = stores.filter((s) => s.ai_role !== 'rider' && (s.active !== false || keyOf(s) === currentKey));
  if (currentStore && !usable.some((s) => keyOf(s) === currentKey)) usable.unshift(currentStore);
  // Two stores can share a name ("Alayon Demo Kitchen" is both the restaurant and the water
  // store in the demo data): add the business type so they can be told apart.
  const nameCount = new Map<string, number>();
  for (const s of usable) nameCount.set(s.name, (nameCount.get(s.name) ?? 0) + 1);
  const label = (s: Store) => {
    const type = (nameCount.get(s.name) ?? 0) > 1 ? businessTypeLabel(s.type) : null;
    return `${s.name}${type ? ` · ${type}` : ''}${s.active === false ? ' (inactive in POS)' : ''}${s.provisioned === false ? ' (no agent yet)' : ''}`;
  };

  async function open(store: Store) {
    const key = store.id ?? store.tenant_id ?? store.name;
    setBusy(key);
    setError(null);
    try {
      const s = await switchStore(store);
      qc.clear(); // nothing cached for one store may show in another
      router.replace(homeFor(s.user.role));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not open that store');
    } finally {
      setBusy(null);
    }
  }

  if (collapsed) {
    return (
      <div className="px-2.5 pb-3" title={currentStore?.name ?? 'Store'}>
        <div className="h-9 w-full rounded-lg bg-surface-2 border border-border grid place-items-center text-xs font-semibold">
          {(currentStore?.name ?? '?').slice(0, 2).toUpperCase()}
        </div>
      </div>
    );
  }

  return (
    <div className="px-2.5 pb-3">
      <label htmlFor="store-switcher" className="micro px-1 pb-1 block">Store</label>
      <div className="relative">
        <select
          id="store-switcher"
          className={cn(
            'w-full h-10 appearance-none rounded-lg bg-surface-2 border border-border pl-3 pr-8 text-sm',
            'focus:outline-none focus:border-brand-400 focus:ring-2 focus:ring-brand-500/25',
          )}
          value={currentKey}
          disabled={!!busy || usable.length < 2}
          onChange={(e) => {
            const s = usable.find((x) => keyOf(x) === e.target.value);
            if (s && keyOf(s) !== currentKey) void open(s);
          }}
        >
          {!currentStore && <option value="">Choose a store</option>}
          {usable.map((s) => (
            <option key={keyOf(s) || s.name} value={keyOf(s)}>{label(s)}</option>
          ))}
        </select>
        <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-muted">
          {busy ? <Loader2 size={14} className="animate-spin" /> : <ChevronsUpDown size={14} />}
        </span>
      </div>
      {currentStore?.type && (
        <div className="px-1 pt-1 text-[11px] text-muted-2">{businessTypeLabel(currentStore.type)}</div>
      )}
      {error && <p role="alert" className="px-1 pt-1 text-[11px] text-danger">{error}</p>}
    </div>
  );
}
