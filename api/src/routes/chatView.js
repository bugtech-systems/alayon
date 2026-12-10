// src/routes/chatView.js
// The Chat view: a plain chat with the store's agent for staff testing and,
// later, customers. It can only send messages and rate replies up or down.
// No traces, overrides, corrections or notes pass through here; training
// happens in the Playground (routes/playground.js) and the review queue.
import { Router } from 'express';
import { startStream, withProgress } from '../runtime/progress.js';
import { z } from 'zod';
import { q, one, newId, nowMs } from '../db.js';
import { runTurn } from '../langchain/turn.js';
import { rerunnableTurn, rewindTurn } from '../langchain/rewind.js';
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
  // ?stream=1: NDJSON progress lines while the turn runs, then {type:'result'} (or {type:'error'}).
  const write = req.query.stream === '1' ? startStream(res) : null;

  const go = () => runTurn({
    channel: CHANNEL,
    sessionId: sessionId || null,
    contactNumber: contact ? sanitizePhoneNumber(contact) || contact : null,
    text: message,
    // Live behaviour only: never train from this view.
    overrides: { train_mode: 'off' },
    returnTrace: false,
  });
  const result = write
    ? await withProgress((p) => write({ type: 'progress', kind: p.kind, stage: p.stage, tool: p.tool, phase: p.phase, write: p.write, ok: p.ok, ms: p.ms, at: p.at }), go)
    : await go();

  if (result?.ok === false && !result.reply) {
    log.warn(`[chat-view] turn failed: ${result.error || 'unknown'}`);
    if (write) { write({ type: 'error', ok: false, error: 'the agent could not answer right now' }); return res.end(); }
    return res.status(502).json({ ok: false, error: 'the agent could not answer right now' });
  }
  const body = {
    ok: true,
    session_id: result.session_id || result.session?.id || sessionId || null,
    inbound: publicMessage(result.inbound),
    outbound: publicMessage(result.outbound),
    reply: result.reply ?? result.outbound?.message ?? '',
    // Lets the view offer Yes and No buttons while the agent waits for a confirmation.
    awaiting: result.awaiting === 'confirmation' ? 'confirmation' : result.awaiting ? 'answer' : null,
  };
  if (write) { write({ type: 'result', ...body }); res.end(); } else res.json(body);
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
  const turn = await rerunnableTurn(req.params.id, { channel: CHANNEL });
  if (turn.error) {
    const error = turn.status === 403 ? 'only Chat view replies can be regenerated here'
      : turn.error.replace('re-run', 'regenerated');
    return res.status(turn.status).json({ ok: false, error });
  }
  const { out, inbound, session } = turn;
  await rewindTurn(turn);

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
