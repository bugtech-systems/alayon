'use client';
// App frame: sidebar with the store switcher and the screens this role may use,
// a top bar with the current screen, and the user's role.
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { createLocalStore, useLocalStore } from '@/lib/localStore';
import { LogOut, Menu, PanelLeftClose, PanelLeftOpen, Sparkles, X } from 'lucide-react';
import { cn } from '@/lib/cn';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can, isStudioRole, ROLE_LABEL } from '@/lib/auth/roles';
import { Badge } from '@/components/ui/Badge';
import { ALL_NAV_ITEMS, NAV_GROUPS, type NavItem } from './nav';
import { StoreSwitcher } from './StoreSwitcher';
import { RoleGate } from './AuthGate';

const collapsedStore = createLocalStore<boolean>('alayon.studio.sidebar-collapsed', (raw) => raw === 'true', false);

export function Shell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() || '';
  const router = useRouter();
  const { session, currentStore, signOut } = useAuth();
  const role = session?.user.role;
  const collapsed = useLocalStore(collapsedStore) ?? false;
  // The mobile drawer belongs to the page it was opened on, so navigating closes it.
  const [drawerPath, setDrawerPath] = useState<string | null>(null);
  const mobileOpen = drawerPath === pathname;
  const setMobileOpen = (open: boolean) => setDrawerPath(open ? pathname : null);

  const groups = useMemo(
    () => NAV_GROUPS.map((g) => ({ ...g, items: g.items.filter((i) => can(role, i.needs)) })).filter((g) => g.items.length),
    [role],
  );
  const active = ALL_NAV_ITEMS.find((i) => pathname === i.href || pathname.startsWith(i.href + '/'));

  function toggle() {
    collapsedStore.set(!collapsed);
  }

  function logout() {
    signOut();
    router.replace('/login');
  }

  const sidebar = (isCollapsed: boolean) => (
    <>
      <div className={cn('flex items-center gap-2.5 px-4 h-14 shrink-0', isCollapsed && 'justify-center px-0')}>
        <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-brand-300 to-brand-600 grid place-items-center text-accent-fg shadow-[var(--shadow-glow)]">
          <Sparkles size={16} aria-hidden />
        </div>
        {!isCollapsed && (
          <div className="min-w-0">
            <div className="text-sm font-semibold tracking-tight leading-tight">Alayon AI Studio</div>
            <div className="text-[11px] text-muted-2 leading-tight">Train each store&apos;s agent</div>
          </div>
        )}
      </div>

      <StoreSwitcher collapsed={isCollapsed} />

      <nav aria-label="Studio" className="flex-1 min-h-0 overflow-y-auto no-scrollbar px-2.5 pb-3">
        {groups.map((g) => (
          <div key={g.label} className="mb-4">
            {!isCollapsed && <div className="micro px-2 pb-1.5 pt-1">{g.label}</div>}
            <ul className="space-y-0.5">
              {g.items.map((item) => (
                <li key={item.href}><NavLink item={item} active={active?.href === item.href} collapsed={isCollapsed} /></li>
              ))}
            </ul>
          </div>
        ))}
      </nav>

      <div className={cn('border-t border-border/80 p-2.5 flex items-center gap-2', isCollapsed && 'flex-col')}>
        {!isCollapsed && (
          <div className="min-w-0 flex-1 px-1">
            <div className="text-xs font-medium truncate">{session?.user.username ?? session?.user.email}</div>
            {isStudioRole(role) && <Badge tone="brand" className="mt-1">{ROLE_LABEL[role]}</Badge>}
          </div>
        )}
        <button type="button" onClick={logout} className="h-8 w-8 grid place-items-center rounded-lg text-muted hover:text-foreground hover:bg-surface-2" aria-label="Sign out" title="Sign out">
          <LogOut size={15} />
        </button>
      </div>
    </>
  );

  return (
    <div className="h-dvh flex overflow-hidden bg-background text-foreground">
      <aside className={cn('hidden md:flex shrink-0 flex-col border-r border-border/80 glass transition-[width] duration-200', collapsed ? 'w-[72px]' : 'w-[248px]')}>
        {sidebar(collapsed)}
      </aside>

      {mobileOpen && (
        <div className="md:hidden fixed inset-0 z-40 flex" role="dialog" aria-modal="true" aria-label="Navigation">
          <div className="absolute inset-0 bg-black/60" onClick={() => setMobileOpen(false)} />
          <aside className="relative w-[260px] flex flex-col bg-surface border-r border-border animate-slide">{sidebar(false)}</aside>
        </div>
      )}

      <div className="flex-1 min-w-0 flex flex-col">
        <header className="h-14 shrink-0 flex items-center gap-3 px-4 border-b border-border/80 glass">
          <button type="button" className="md:hidden h-8 w-8 grid place-items-center rounded-lg text-muted hover:bg-surface-2" onClick={() => setMobileOpen(!mobileOpen)} aria-label="Open navigation">
            {mobileOpen ? <X size={16} /> : <Menu size={16} />}
          </button>
          <button type="button" className="hidden md:grid h-8 w-8 place-items-center rounded-lg text-muted hover:bg-surface-2" onClick={toggle} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
            {collapsed ? <PanelLeftOpen size={16} /> : <PanelLeftClose size={16} />}
          </button>
          <div className="min-w-0">
            <h1 className="text-sm font-semibold truncate">{active?.label ?? 'Studio'}</h1>
            {active?.hint && <p className="text-[11px] text-muted-2 truncate">{active.hint}</p>}
          </div>
          <div className="ml-auto flex items-center gap-2 text-xs text-muted">
            {currentStore && <span className="hidden sm:inline truncate max-w-[220px]">{currentStore.name}</span>}
            {currentStore?.tenant_id && <Badge className="font-mono">{currentStore.tenant_id}</Badge>}
          </div>
        </header>
        <main className="flex-1 min-h-0 overflow-y-auto scroll-region"><RoleGate>{children}</RoleGate></main>
      </div>
    </div>
  );
}

function NavLink({ item, active, collapsed }: { item: NavItem; active: boolean; collapsed: boolean }) {
  const Icon = item.icon;
  return (
    <Link
      href={item.href}
      aria-current={active ? 'page' : undefined}
      title={collapsed ? item.label : undefined}
      className={cn(
        'flex items-center gap-2.5 rounded-lg px-2.5 h-9 text-sm transition-colors',
        collapsed && 'justify-center px-0',
        active ? 'bg-brand-500/15 text-brand-100 ring-brand-soft' : 'text-muted hover:text-foreground hover:bg-surface-2',
      )}
    >
      <Icon size={16} className="shrink-0" />
      {!collapsed && <span className="truncate">{item.label}</span>}
    </Link>
  );
}
