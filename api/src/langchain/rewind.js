// src/langchain/rewind.js
// Undo the latest turn of a conversation so it can run again (Chat view regenerate,
// Playground re-run with another intent). The session goes back to its state before
// the turn, and the turn's messages are soft-deleted. A turn that wrote to the POS
// (an order, a payment, a cancellation) is never rewound, so a re-run cannot repeat a write.
import { q, one, nowMs } from '../db.js';
import { updateSession } from './session.js';
import { dropSessionContext } from '../runtime/sessionContext.js';
import { turnFacts } from '../turns/turnRecord.js';
import { withSessionEdit } from '../session/edit.js';

/** The reply, its customer message and session, or { error, status } when it cannot be re-run. */
export async function rerunnableTurn(messageId, { channel = null } = {}) {
  const out = await one(
    `SELECT id, session_id, parent_id, direction, message, meta, created_at
       FROM ai_messages WHERE id = $1 AND deleted_at IS NULL`, [messageId]);
  if (!out || out.direction !== 'out') return { error: 'reply not found', status: 404 };
  const facts = turnFacts(out.meta);
  if (channel && facts.channel !== channel) return { error: `only ${channel} replies can be re-run here`, status: 403 };
  const latest = await one(
    `SELECT id FROM ai_messages WHERE session_id = $1 AND direction = 'out' AND deleted_at IS NULL
      ORDER BY created_at DESC, id DESC LIMIT 1`, [out.session_id]);
  if (latest?.id !== out.id) return { error: 'only the latest reply can be re-run', status: 409 };
  if (facts.wrotePos) {
    return { error: 'this reply changed POS data (an order or payment), so it cannot be re-run', status: 409 };
  }
  const inbound = out.parent_id ? await one(`SELECT id, message, created_at FROM ai_messages WHERE id = $1`, [out.parent_id]) : null;
  if (!inbound?.message) return { error: 'the customer message for this reply is missing', status: 409 };
  const session = await one(`SELECT id, flow_state, contact_number, customer_id FROM ai_sessions WHERE id = $1`, [out.session_id]);
  if (!session) return { error: 'conversation not found', status: 404 };
  return { out, inbound, session };
}

/**
 * Put the session back as it was before `out`, and soft-delete the turn (meta gets `extraMeta`).
 * Holds the session lock, so a Turn cannot run in between. What the undone Turn left for the next
 * one is cleared too: the slots it asked for, the tool it ran, the results it kept, and where its
 * slot values came from.
 */
export async function rewindTurn(turn, extraMeta = null) {
  return withSessionEdit(turn.session.id, async (fresh) => rewindLocked(turn, fresh, extraMeta));
}

async function rewindLocked({ out, inbound, session: given }, fresh, extraMeta) {
  // Re-read under the lock: the session may have changed since the caller looked.
  const session = fresh ? (await one(`SELECT id, flow_state, contact_number, customer_id FROM ai_sessions WHERE id = $1`, [given.id])) || given : given;
  const before = turnFacts(out.meta).sessionBefore;
  const flow = session.flow_state && typeof session.flow_state === 'object' ? { ...session.flow_state } : {};
  if (Array.isArray(flow.turn_context)) {
    const ctx = flow.turn_context.slice();
    // Drop this turn's user and assistant entries from the end of the context window.
    while (ctx.length && ctx.at(-1)?.role === 'assistant' && ctx.at(-1)?.text === out.message) ctx.pop();
    if (ctx.length && ctx.at(-1)?.role === 'user' && ctx.at(-1)?.text === inbound.message) ctx.pop();
    flow.turn_context = ctx;
  }
  delete flow.last_turn;
  delete flow.last_tool;
  flow.awaiting_slots = [];
  flow.awaiting_intent = null;
  // When the undone Turn started: what it kept or changed is newer than its customer message.
  const outAt = Number(inbound?.created_at || out.created_at) || 0;
  if (flow.tool_results && typeof flow.tool_results === 'object') {
    flow.tool_results = Object.fromEntries(Object.entries(flow.tool_results).filter(([, r]) => Number(r?.at || 0) < outAt));
  }
  const restoredSlots = before && typeof before === 'object' ? (before.slots ?? {}) : null;
  if (restoredSlots && flow.slot_sources && typeof flow.slot_sources === 'object') {
    flow.slot_sources = Object.fromEntries(Object.entries(flow.slot_sources)
      .filter(([k, src]) => k in restoredSlots && Number(src?.at || 0) < outAt));
  }
  const patch = { flow_state: flow };
  if (before && typeof before === 'object') {
    Object.assign(patch, {
      current_scope: before.current_scope ?? null,
      current_intent: before.current_intent ?? null,
      prev_intent: before.prev_intent ?? null,
      next_intent: before.next_intent ?? null,
      next_scope: before.next_scope ?? null,
      awaiting: before.awaiting ?? null,
      pending_action: before.pending_action ?? null,
      slots: before.slots ?? {},
      turn_count: Number(before.turn_count || 0),
    });
  }
  await updateSession(session.id, patch);
  // The context copy in flow_state is pruned to the restored turn count on the next load.
  await dropSessionContext(session.id);
  const t = nowMs();
  await q(
    `UPDATE ai_messages SET deleted_at = $1, updated_at = $1,
            meta = CASE WHEN $3::jsonb IS NULL THEN meta ELSE COALESCE(meta, '{}'::jsonb) || $3::jsonb END
      WHERE id = ANY($2::text[])`,
    [t, [out.id, inbound.id], extraMeta ? JSON.stringify(extraMeta) : null]);
}
