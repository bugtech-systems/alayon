'use client';
// A value kept in localStorage that React components can subscribe to.
// On the server and before hydration the snapshot is `undefined`.
import { useSyncExternalStore } from 'react';

export type LocalStore<T> = {
  get: () => T | undefined;
  set: (value: T | null) => void;
  subscribe: (fn: () => void) => () => void;
};

export function createLocalStore<T>(key: string, parse: (raw: string) => T | null, fallback: T | null = null): LocalStore<T | null> {
  const listeners = new Set<() => void>();
  let cache: { raw: string | null; value: T | null } | null = null;

  const read = (): T | null => {
    let raw: string | null = null;
    try { raw = window.localStorage.getItem(key); } catch { /* storage unavailable */ }
    if (cache && cache.raw === raw) return cache.value;
    let value: T | null = fallback;
    if (raw !== null) {
      try { value = parse(raw); } catch { value = fallback; }
    }
    cache = { raw, value };
    return value;
  };

  const emit = () => listeners.forEach((fn) => fn());

  return {
    get: () => (typeof window === 'undefined' ? undefined : read()),
    set: (value) => {
      try {
        if (value === null) window.localStorage.removeItem(key);
        else window.localStorage.setItem(key, JSON.stringify(value));
      } catch { /* storage unavailable */ }
      cache = null;
      emit();
    },
    subscribe: (fn) => {
      listeners.add(fn);
      const onStorage = (e: StorageEvent) => { if (e.key === key) { cache = null; fn(); } };
      window.addEventListener('storage', onStorage);
      return () => { listeners.delete(fn); window.removeEventListener('storage', onStorage); };
    },
  };
}

export function useLocalStore<T>(store: LocalStore<T>): T | undefined {
  return useSyncExternalStore(store.subscribe, store.get, () => undefined);
}
