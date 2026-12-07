import { Router } from 'express';
import { log } from '../logger.js';
import { q, one, nowMs } from '../db.js';
import { sanitizePhoneNumber } from '../utils/helpers.js';
import { upsertTraining } from '../langchain/retrieve.js';
import { runTurn } from '../langchain/turn.js';
import { getSettings, getSmsSettings } from '../ai/repos.js';
import { id } from '../utils/ids.js';
import { resolveCustomer } from '../langchain/customerState.js';

/* ─────────────────────────────────────────────────────────────
 * SMS persistence helpers
 * ───────────────────────────────────────────────────────────── */


async function persistOutboundSms({ conversationId, customerId, phone, text }) {
  if (!conversationId) return null;
  const t = nowMs();
  try {
    const messageId = id('sms');
    // await q(
    //   `INSERT INTO sms_messages
    //      (id, conversation_id, customer_id, contact_number,
    //       direction, message, status, sent_at, created_at, updated_at)
    //    VALUES ($1,$2,$3,$4,'out',$5,'sent',$6,$6,$6)`,
    //   [messageId, conversationId, customerId || null, sanitizePhoneNumber(phone), text, t],
    // );
    await q(
      `UPDATE sms_conversations
          SET last_message = $1, last_message_time = $2, updated_at = $2
        WHERE id = $3`,
      [text, t, conversationId],
    );
    return messageId;
  } catch (e) {
    log.error?.('persistOutboundSms failed', e);
    return null;
  }
}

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



chatRouter.post('/sms/inbound', async (req, res) => {
  try {
    const {
      from,
      text,
      customer_id,
      session_id,
      scope,
      options,
      overrides,
      messageId: inboundMessageId,
    } = req.body || {};
    // The GSM worker persists the inbound row and sends its id; nothing else assigns one here.
    const messageId = inboundMessageId || null;

    /* ── 0. Validate ─────────────────────────────────────── */
    const phone = sanitizePhoneNumber(from);
    if (!phone) {
      return res.status(400).json({ ok: false, error: 'from is required' });
    }
    if (!text || !String(text).trim()) {
      return res.status(400).json({ ok: false, error: 'text is required' });
    }
    const message = String(text).trim();

    // /* ── 1. Persist inbound first (never lose a message) ─── */
    // const { conversationId, messageId } = await persistInboundSms({
    //   phone,
    //   text: message,
    //   customerId: customer_id || null,
    // });

    /* ── 2. Load settings (AI on/off, auto-reply, mode) ─── */
    const settings = await getSettings();
    const smsSettings = await getSmsSettings();
    const trainingMode = settings?.training_mode === true;
    let {customer} = await resolveCustomer({contactNumber: phone});

    const baseResponse = {
      session_id: session_id || null,
      training_mode: trainingMode,
      settings: {
        ai_enabled: settings.enabled,
        sms_auto_reply_enabled: smsSettings.auto_reply_enabled,
        has_auto_reply_message: !!smsSettings.auto_reply_message,
      },
    };


    /* ── 3. Gate 1: AI disabled ──────────────────────────── */
    if (!settings.enabled) {
      const autoReply = smsSettings.auto_reply_message;

      if (autoReply) {
        const outboundId = await persistOutboundSms({
          customerId: customer?.id || null,
          phone,
          text: autoReply,
        });
        log.info?.(`sms/inbound from=${phone} replied reason=ai_disabled`);
        return res.json({
          ok: true,
          replied: true,
          reason: 'ai_disabled',
          response_text: autoReply,
          message_id: outboundId,
          ...baseResponse,
        });
      }

      log.info?.(`sms/inbound from=${phone} skipped reason=ai_disabled_no_auto_reply`);
      return res.json({
        ok: true,
        replied: false,
        reason: 'ai_disabled_no_auto_reply',
        response_text: null,
        message_id: messageId,
        ...baseResponse,
      });
    }

    /* ── 4. Gate 2a: SMS auto-reply disabled ─────────────── */
    if (!smsSettings.auto_reply_enabled) {
      log.info?.(`sms/inbound from=${phone} skipped reason=sms_auto_reply_disabled`);
      return res.json({
        ok: true,
        replied: false,
        reason: 'sms_auto_reply_disabled',
        response_text: null,
        message_id: messageId,
        ...baseResponse,
      });
    }



    /* ── 6. Run the turn (one engine; training_mode no longer picks it) ── */
    const mergedOverrides = { ...(options || {}), ...(overrides || {}) };

    let result;
    try {
      result = await runTurn({
        channel: 'sms',
        sessionId: session_id || null,
        customerId: customer_id || customer?.id || null,
        contactNumber: phone,
        text: message,
        requestedScope: scope || null,
        overrides: mergedOverrides,
        returnTrace: options?.return_trace !== false,
      });
    } catch (agentErr) {
      log.error('sms/inbound turn failed', agentErr);
      const reply =
        settings.auto_reply_message || settings.defaultauto_reply_message;

      const outboundId = await persistOutboundSms({
        customerId: customer_id || null,
        phone,
        text: reply,
      });
      return res.json({
        ok: true,
        replied: true,
        reason: 'agent_error',
        response_text: reply,
        error: agentErr?.message || String(agentErr),
        message_id: outboundId,
        ...baseResponse,
      });
    }

    /* ── 7. Extract reply (unified shape) ────────────────── */
    // runAgentChat historically returns { response | reply | message, scope, intent }
    // runTurn historically returns { reply, scope, intent, session }
    const replyText =
      result?.response || result?.reply || result?.message || null;
    /* ── 8. Persist outbound if we have a reply ──────────── */
    if (replyText) {
      await persistOutboundSms({
        customerId: customer_id || customer?.id || null,
        phone,
        text: replyText,
      });
    }

    /* ── 9. Respond ──────────────────────────────────────── */
    return res.json({
      ...result,
      ok: !result?.error,
      replied: !!replyText,
      reason: result?.error ? 'agent_error' : result?.held_for_review ? 'held_for_review' : 'agent_reply',
      response_text: replyText,
      session_id: result?.session?.id || session_id || null,
      ...baseResponse,
    });
  } catch (e) {
    log.error('POST /api/agent/sms/inbound failed', e);
    return res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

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
