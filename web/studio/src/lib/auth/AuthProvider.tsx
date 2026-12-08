'use client';
// Studio session: the token the AI API issued after a POS sign-in, the user and
// the stores on their POS account. Kept in localStorage until it expires.
import { createContext, useCallback, useContext, useEffect, useMemo } from 'react';
import { createLocalStore, useLocalStore } from '@/lib/localStore';
import { api, configureApi } from '@/lib/api/client';
import { PosSessionResponse, StoresResponse, type SessionUser, type Store } from '@/lib/api/schemas';

const STORAGE_KEY = 'alayon.studio.session';

export type StudioSession = { token: string; user: SessionUser; stores: Store[] };

type SignInInput = { email: string; password?: string; pin?: string; storeId?: string };

type AuthState = {
  ready: boolean;
  session: StudioSession | null;
  currentStore: Store | null;
  signIn: (input: SignInInput) => Promise<StudioSession>;
  switchStore: (store: Store) => Promise<StudioSession>;
  refreshStores: () => Promise<void>;
  signOut: () => void;
};

const AuthContext = createContext<AuthState | null>(null);

/** Seconds since epoch when the JWT expires, or null when it carries no exp. */
function tokenExpiry(token: string): number | null {
  try {
    const part = token.split('.')[1];
    const json = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
    return typeof json.exp === 'number' ? json.exp : null;
  } catch {
    return null;
  }
}

/** The saved session, dropped when its token has expired. */
const sessionStore = createLocalStore<StudioSession>(STORAGE_KEY, (raw) => {
  const s = JSON.parse(raw) as StudioSession;
  if (!s?.token) return null;
  const exp = tokenExpiry(s.token);
  return exp && exp * 1000 <= Date.now() ? null : s;
});

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const snapshot = useLocalStore(sessionStore);
  const ready = snapshot !== undefined;
  const session = snapshot ?? null;

  const save = useCallback((s: StudioSession | null) => sessionStore.set(s), []);
  const signOut = useCallback(() => sessionStore.set(null), []);

  useEffect(() => {
    configureApi({ token: () => sessionStore.get()?.token ?? null, onUnauthorized: signOut });
  }, [signOut]);

  const fromResponse = useCallback((r: PosSessionResponse, previous?: Store[]): StudioSession => ({
    token: r.token,
    user: r.user,
    stores: r.stores ?? previous ?? [],
  }), []);

  const signIn = useCallback(async ({ email, password, pin, storeId }: SignInInput) => {
    const r = await api('/auth/pos-login', {
      method: 'POST',
      auth: false,
      body: { email, ...(pin ? { pin } : { password }), ...(storeId ? { store_id: storeId } : {}) },
    }, PosSessionResponse);
    const s = fromResponse(r);
    save(s);
    return s;
  }, [fromResponse, save]);

  const switchStore = useCallback(async (store: Store) => {
    const body = store.id ? { pos_store_id: store.id } : { tenant_id: store.tenant_id };
    const r = await api('/auth/switch', { method: 'POST', body }, PosSessionResponse);
    const s = fromResponse(r, sessionStore.get()?.stores);
    save(s);
    return s;
  }, [fromResponse, save]);

  const refreshStores = useCallback(async () => {
    const cur = sessionStore.get();
    if (!cur) return;
    const r = await api('/auth/stores', {}, StoresResponse);
    save({ ...cur, stores: r.stores });
  }, [save]);

  const currentStore = useMemo(() => {
    if (!session) return null;
    const { user, stores } = session;
    return stores.find((s) => (user.pos_store_id && s.id === user.pos_store_id) || s.tenant_id === user.tenant_id) ?? null;
  }, [session]);

  const value = useMemo<AuthState>(
    () => ({ ready, session, currentStore, signIn, switchStore, refreshStores, signOut }),
    [ready, session, currentStore, signIn, switchStore, refreshStores, signOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
