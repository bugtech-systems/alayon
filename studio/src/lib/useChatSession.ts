'use client';
// Which conversation a chat screen continues, kept per store and per screen in
// localStorage, so a reload returns to the same conversation.
import { useMemo } from 'react';
import { createLocalStore, useLocalStore } from './localStore';

export function useChatSession(screen: 'chat' | 'playground', tenantId: string | null | undefined) {
  const store = useMemo(
    () => createLocalStore<string>(`alayon.studio.${screen}.session.${tenantId || 'none'}`, (raw) => JSON.parse(raw) as string),
    [screen, tenantId],
  );
  const sessionId = useLocalStore(store) ?? null;
  return { sessionId, setSessionId: (id: string | null) => store.set(id) };
}
