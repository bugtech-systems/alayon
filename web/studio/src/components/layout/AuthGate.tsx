'use client';
import { useEffect } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { Loader2, ShieldAlert } from 'lucide-react';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can, homeFor } from '@/lib/auth/roles';
import { ALL_NAV_ITEMS } from './nav';
import { Empty } from '@/components/ui/Empty';
import { Button } from '@/components/ui/Button';

/** Sends signed-out users to /login. */
export function AuthGate({ children }: { children: React.ReactNode }) {
  const { ready, session } = useAuth();
  const router = useRouter();
  const pathname = usePathname() || '/';

  useEffect(() => {
    if (ready && !session) router.replace(`/login?next=${encodeURIComponent(pathname)}`);
  }, [ready, session, router, pathname]);

  if (!ready || !session) {
    return (
      <div className="h-dvh grid place-items-center text-muted" aria-busy="true">
        <Loader2 className="animate-spin" size={20} aria-label="Loading" />
      </div>
    );
  }

  return <>{children}</>;
}

/** Inside the shell: a role that may not use this screen sees why, with a way back. */
export function RoleGate({ children }: { children: React.ReactNode }) {
  const { session } = useAuth();
  const router = useRouter();
  const pathname = usePathname() || '/';
  const item = ALL_NAV_ITEMS.find((i) => pathname === i.href || pathname.startsWith(i.href + '/'));
  if (session && item && !can(session.user.role, item.needs)) {
    return (
      <Empty
        className="h-full"
        icon={<ShieldAlert size={18} />}
        title="Your role cannot open this screen"
        description="Ask the store owner for a role with access, or open another screen."
        action={<Button variant="secondary" onClick={() => router.replace(homeFor(session.user.role))}>Go to my start screen</Button>}
      />
    );
  }
  return <>{children}</>;
}
