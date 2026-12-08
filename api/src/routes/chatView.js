// src/routes/chatView.js
// The Chat view: a plain chat with the store's agent for staff testing and,
// later, customers. It can only send messages and rate replies up or down.
// No traces, overrides, corrections or notes pass through here; training
// happens in the Playground (routes/playground.js) and the review queue.
import { Router } from 'express';
import { z } from 'zod';
import { q, one, newId, nowMs } from '../db.js';
import { runTurn } from '../langchain/turn.js';
import { updateSession } from '../langchain/session.js';
import { recordProposal } from '../learning/proposals.js';
import { sanitizePhoneNumber } from '../utils/helpers.js';
import { log } from '../logger.js';

export const chatViewRouter = Router();

const CHANNEL = 'chat';
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const who = (req) => req.user?.username || req.user?.id || 'unknown';

const TurnBody = z.object({
  message: z.string().trim().min(1).max(2000),
  session_id: z.string().max(120).nullish(),
  // Staff may chat as a test customer by phone number; customers will get theirs from their token.
  contact_number: z.string().max(32).nullish(),
}).strict();

const RateBody = z.object({ rating: z.enum(['up', 'down']) }).strict();

/** A message as the Chat view shows it: no meta, no trace. */
const publicMessage = (m) => m && ({
  id: m.id,
  direction: m.direction,
  message: m.message,
  created_at: Number(m.created_at),
  rating: m.meta?.feedback === 'up' || m.meta?.feedback === 'down' ? m.meta.feedback : null,
  follow_up: m.direction === 'out' ? m.meta?.loop?.outcome ?? null : null,
});

chatViewRouter.get('/chat-view/session/:id/details', wrap(async (req, res) => {
  const session = await one(
    `SELECT id, current_intent, current_scope, awaiting, slots, customer_id, contact_number,
            flow_state->'turn_context' AS context,
            flow_state->'customer_snapshot' AS customer
       FROM ai_sessions WHERE id = $1 AND deleted_at IS NULL`, [req.params.id]);
  if (!session) return res.status(404).json({ ok: false, error: 'session not found' });
  res.json({ ok: true, session });
}));

/** POST /chat-view/turn { message, session_id?, contact_number? } */
chatViewRouter.post('/chat-view/turn', wrap(async (req, res) => {
  const parsed = TurnBody.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ ok: false, error: 'message is required (1 to 2000 characters)' });
  const { message, session_id: sessionId, contact_number: contact } = parsed.data;

  const result = await runTurn({
    channel: CHANNEL,
    sessionId: sessionId || null,
    contactNumber: contact ? sanitizePhoneNumber(contact) || contact : null,
    text: message,
    // Live behaviour only: never train from this view.
    overrides: { train_mode: 'off' },
    returnTrace: false,
  });

  if (result?.ok === false && !result.reply) {
    log.warn(`[chat-view] turn failed: ${result.error || 'unknown'}`);
    return res.status(502).json({ ok: false, error: 'the agent could not answer right now' });
  }
  res.json({
    ok: true,
    session_id: result.session_id || result.session?.id || sessionId || null,
    inbound: publicMessage(result.inbound),
    outbound: publicMessage(result.outbound),
    reply: result.reply ?? result.outbound?.message ?? '',
    // Lets the view offer Yes and No buttons while the agent waits for a confirmation.
    awaiting: result.awaiting === 'confirmation' ? 'confirmation' : result.awaiting ? 'answer' : null,
  });
}));

/** GET /chat-view/session/:id/messages → the conversation so far. */
chatViewRouter.get('/chat-view/session/:id/messages', wrap(async (req, res) => {
  const rows = await q(
    `SELECT id, direction, message, meta, created_at
       FROM ai_messages
      WHERE session_id = $1 AND deleted_at IS NULL
      ORDER BY created_at ASC, id ASC
      LIMIT 500`,
    [req.params.id],
  );
  res.json({ ok: true, messages: rows.map(publicMessage) });
}));

/**
 * POST /chat-view/messages/:id/rate { rating: 'up' | 'down' }
 * Only replies written in the Chat view can be rated here. A thumbs down keeps
 * the customer's message as a proposal for the review queue.
 */
chatViewRouter.post('/chat-view/messages/:id/rate', wrap(async (req, res) => {
  const parsed = RateBody.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ ok: false, error: 'rating must be up or down' });
  const { rating } = parsed.data;

  const msg = await one(
    `SELECT id, session_id, parent_id, direction, meta->'loop'->>'channel' AS channel
       FROM ai_messages WHERE id = $1 AND deleted_at IS NULL`,
    [req.params.id],
  );
  if (!msg || msg.direction !== 'out') return res.status(404).json({ ok: false, error: 'reply not found' });
  if (msg.channel !== CHANNEL) return res.status(403).json({ ok: false, error: 'only Chat view replies can be rated here' });

  const t = nowMs();
  await q(
    `INSERT INTO ai_message_feedback (id, message_id, session_id, feedback, created_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $6)
     ON CONFLICT (tenant_id, message_id) DO UPDATE
        SET feedback = EXCLUDED.feedback, corrected_intent = NULL, corrected_reply = NULL, note = NULL,
            created_by = EXCLUDED.created_by, updated_at = EXCLUDED.updated_at`,
    [newId('fbk'), msg.id, msg.session_id, rating, who(req), t],
  );

  let proposalId = null;
  if (rating === 'down' && msg.parent_id) {
    const inbound = await one(`SELECT message FROM ai_messages WHERE id = $1`, [msg.parent_id]);
    if (inbound?.message) {
      proposalId = await recordProposal({ utterance: inbound.message, sessionId: msg.session_id, messageId: msg.parent_id, source: 'chat_rating' });
    }
  }
  await q(
    `UPDATE ai_messages SET meta = COALESCE(meta, '{}'::jsonb) || jsonb_build_object('feedback', $1::text, 'feedback_at', $2::bigint), updated_at = $2
      WHERE id = $3`,
    [rating, t, msg.id],
  ).catch(() => {});

  res.json({ ok: true, rating, sent_to_review: Boolean(proposalId) });
}));

/**
 * POST /chat-view/messages/:id/regenerate
 * Asks the agent again for the latest reply in a Chat view conversation: the session is
 * rewound to how it was before that turn, the old pair is soft-deleted, and the same
 * customer message runs again. Refused when the reply wrote to the POS (an order, a
 * payment, a cancellation), so a regenerate can never repeat a write.
 */
chatViewRouter.post('/chat-view/messages/:id/regenerate', wrap(async (req, res) => {
  const out = await one(
    `SELECT id, session_id, parent_id, direction, message, meta, created_at
       FROM ai_messages WHERE id = $1 AND deleted_at IS NULL`,
    [req.params.id],
  );
  if (!out || out.direction !== 'out') return res.status(404).json({ ok: false, error: 'reply not found' });
  if (out.meta?.loop?.channel !== CHANNEL) return res.status(403).json({ ok: false, error: 'only Chat view replies can be regenerated here' });

  const latest = await one(
    `SELECT id FROM ai_messages
      WHERE session_id = $1 AND direction = 'out' AND deleted_at IS NULL
      ORDER BY created_at DESC, id DESC LIMIT 1`,
    [out.session_id],
  );
  if (latest?.id !== out.id) return res.status(409).json({ ok: false, error: 'only the latest reply can be regenerated' });

  const wrote = (out.meta?.loop?.tools || []).some((t) => t?.write && t?.ok);
  if (wrote) {
    return res.status(409).json({ ok: false, error: 'this reply changed POS data (an order or payment), so it cannot be regenerated' });
  }

  const inbound = out.parent_id ? await one(`SELECT id, message FROM ai_messages WHERE id = $1`, [out.parent_id]) : null;
  if (!inbound?.message) return res.status(409).json({ ok: false, error: 'the customer message for this reply is missing' });

  // Rewind the session to its state before this turn.
  const before = out.meta?.analysis?.session?.before;
  const session = await one(`SELECT id, flow_state, contact_number FROM ai_sessions WHERE id = $1`, [out.session_id]);
  if (!session) return res.status(404).json({ ok: false, error: 'conversation not found' });
  const flow = session.flow_state && typeof session.flow_state === 'object' ? { ...session.flow_state } : {};
  if (Array.isArray(flow.turn_context)) {
    const ctx = flow.turn_context.slice();
    // Drop this turn's user and assistant entries from the end of the context window.
    while (ctx.length && ctx.at(-1)?.role === 'assistant' && ctx.at(-1)?.text === out.message) ctx.pop();
    if (ctx.length && ctx.at(-1)?.role === 'user' && ctx.at(-1)?.text === inbound.message) ctx.pop();
    flow.turn_context = ctx;
  }
  delete flow.last_turn;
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

  const t = nowMs();
  await q(`UPDATE ai_messages SET deleted_at = $1, updated_at = $1 WHERE id = ANY($2::text[])`, [t, [out.id, inbound.id]]);

  const result = await runTurn({
    channel: CHANNEL,
    sessionId: session.id,
    contactNumber: session.contact_number || null,
    text: inbound.message,
    overrides: { train_mode: 'off' },
    returnTrace: false,
  });
  if (result?.ok === false && !result.reply) {
    log.warn(`[chat-view] regenerate failed: ${result.error || 'unknown'}`);
    return res.status(502).json({ ok: false, error: 'the agent could not answer right now' });
  }
  log.info(`[chat-view] ${who(req)} regenerated ${out.id}`);
  res.json({
    ok: true,
    session_id: result.session_id || result.session?.id || session.id,
    replaced: [inbound.id, out.id],
    inbound: publicMessage(result.inbound),
    outbound: publicMessage(result.outbound),
    reply: result.reply ?? result.outbound?.message ?? '',
    awaiting: result.awaiting === 'confirmation' ? 'confirmation' : result.awaiting ? 'answer' : null,
  });
}));
