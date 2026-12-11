import { Router } from 'express';
import { log } from '../logger.js';
import { q, one, nowMs } from '../db.js';
import { sanitizePhoneNumber } from '../utils/helpers.js';
import { upsertTraining } from '../langchain/retrieve.js';
import { runTurn } from '../langchain/turn.js';
import { handleInboundSms } from './agent.js';

export const chatRouter = Router();

chatRouter.post('/chat', async (req, res) => {
  try {
    const {
      session_id, contact_number, conversation_id, customer_id,
      message, options = {}, overrides = {}, mode, scope: requested_scope,
    } = req.body || {};

    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ ok: false, error: 'message is required' });
    }

    const optionValues = options && typeof options === 'object' ? options : {};
    // One engine now; `mode` is accepted for compatibility and ignored.
    const mergedOverrides = { ...optionValues, ...(overrides || {}) };

    const result = await runTurn({
      channel: 'studio',
      sessionId: session_id || null,
      customerId: customer_id || null,
      contactNumber: contact_number ? sanitizePhoneNumber(contact_number) || contact_number : null,
      conversationId: conversation_id || null,
      text: String(message).trim(),
      requestedScope: requested_scope || null,
      overrides: mergedOverrides,
      returnTrace: optionValues.return_trace !== false,
    });

    return res.json({ ...result });
  } catch (e) {
    log.error('POST /api/chat failed', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
});



chatRouter.post('/sms/inbound', (req, res) => handleInboundSms(req, res, { worker: true }));

chatRouter.post('/chat/regenerate', async (req, res) => {
  try {
    const { session_id, message_id } = req.body || {};
    if (!session_id || !message_id) {
      return res.status(400).json({ error: 'session_id and message_id required' });
    }
    const orig = await one(
      `SELECT * FROM ai_messages WHERE id = $1 AND session_id = $2
        AND direction = 'out' AND deleted_at IS NULL`,
      [message_id, session_id],
    );
    if (!orig) return res.status(400).json({ error: 'invalid target message' });

    const inbound = await one(
      `SELECT * FROM ai_messages WHERE session_id = $1 AND direction = 'in'
        AND created_at < $2 AND deleted_at IS NULL
        ORDER BY created_at DESC LIMIT 1`,
      [session_id, orig.created_at],
    );
    if (!inbound) return res.status(400).json({ error: 'no inbound to regenerate from' });

    await q(`UPDATE ai_messages SET deleted_at = $1, updated_at = $1 WHERE id = $2`,
      [nowMs(), orig.id]);

    // const result = await runAgentChat({
    //   contactNumber: orig.contact_number,
    //   userText: inbound.message.trim(),
    //   conversationId: orig.conversation_id || null,
    //   sessionId: session_id || null,
    //   customerId: orig.customer_id || null,
    //   returnTrace: true,
    // });

    //         const result = await runTurn({
    //   sessionId: session_id || null,
    //   customerId: customer_id || null,
    //   contactNumber: contact_number ? sanitizePhoneNumber(contact_number) || contact_number : null,
    //   conversationId: conversation_id || null,
    //   text: String(message).trim(),
    //   requestedScope: requested_scope || null,
    //   // overrides: overrides || {},
    //   returnTrace:  options?.return_trace !== false,
    // });


    const result = await runTurn({
      channel: 'studio',
      sessionId: session_id,
      contactNumber: orig.contact_number,
      conversationId: orig.conversation_id,
      customerId: orig.customer_id,
      text: inbound.message.trim(),
      returnTrace: true,
    });




    return res.json({ ...result });
  } catch (e) {
    log.error('POST /chat/regenerate failed', e);
    return res.status(500).json({ error: e.message });
  }
});

chatRouter.get('/chat/sessions/:id', async (req, res) => {
  const row = await one(`SELECT * FROM ai_sessions WHERE id = $1`, [req.params.id]);
  if (!row) return res.status(404).json({ ok: false, error: 'not found' });
  return res.json({ ok: true, session: row });
});

chatRouter.get('/chat/sessions/:id/messages', async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 200);
  const raw = await q(
    `SELECT id, direction, message, intent, stage, pass_no, parent_id, meta, created_at
       FROM ai_messages WHERE session_id = $1 AND deleted_at IS NULL
       ORDER BY created_at DESC LIMIT $2`,
    [req.params.id, limit],
  );
  return res.json({ ok: true, messages: (raw.rows || raw || []).reverse() });
});

chatRouter.post('/chat/train', async (req, res) => {
  try {
    const {
      id, intent, scope, kind, dialect, user_text, response_text, context_text,
      prev_intent, current_intent, source, quality,
    } = req.body || {};
    if (!user_text) return res.status(400).json({ ok: false, error: 'user_text is required' });

    const rowId = await upsertTraining({
      id, intent, scope, kind, dialect, userText: user_text, responseText: response_text,
      contextText: context_text, prevIntent: prev_intent, currentIntent: current_intent,
      source, quality,
    });
    return res.json({ ok: true, id: rowId });
  } catch (e) {
    log.error('POST /chat/train failed', e);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

chatRouter.get('/chat/intents', async (_req, res) => {
  const raw = await q(
    `SELECT id, name, scope, description, flow_mode, priority,
            confidence_threshold, next_intents, confirmation_required, is_active
       FROM ai_intents WHERE deleted_at IS NULL
       ORDER BY priority DESC, name ASC`,
  );
  return res.json({ ok: true, intents: raw.rows || raw || [] });
});
