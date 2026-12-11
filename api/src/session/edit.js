// src/session/edit.js
// Changing a session outside a Turn (Studio, Playground, Rewind) under the same lock a Turn
// holds, so an edit and a Turn never write over each other.
import { q, one, currentTenant } from '../db.js';
import { withSessionLock } from '../runtime/locks.js';
import { pgSlotStore, editSlots } from './slots.js';

/** Run fn(session) holding the session's lock. fn gets null when there is no such session. */
export async function withSessionEdit(sessionId, fn) {
  const row = await one(`SELECT id, contact_number, conversation_id FROM ai_sessions WHERE id = $1`, [sessionId]);
  if (!row) return fn(null);
  return withSessionLock(currentTenant(), row, () => fn(row));
}

/**
 * A person's change to the slots, kept in the ledger as from staff. `slots` replaces the whole set
 * (a slot left out is removed); `remove` drops named slots. Call inside withSessionEdit.
 */
export async function staffEditSlots(sessionId, { slots = undefined, remove = [] } = {}) {
  return editSlots(pgSlotStore({ q, one }), sessionId, (ledger) => {
    if (remove?.length) ledger.remove(remove, { reason: 'removed in Studio' });
    if (slots && typeof slots === 'object') {
      ledger.remove(Object.keys(ledger.view()).filter((k) => !(k in slots)), { reason: 'removed in Studio' });
      for (const [k, v] of Object.entries(slots)) {
        if (v === null || v === undefined || v === '') ledger.remove([k], { reason: 'cleared in Studio' });
        else ledger.set(k, v, 'staff', { reason: 'edited in Studio' });
      }
    }
  });
}
