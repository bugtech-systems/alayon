// src/routes/agent.js
'use strict';

import { Router } from 'express';
import { runTurn } from '../langchain/turn.js';
import { log } from '../logger.js';
import { toolsCatalog } from '../tools/index.js';
import { sanitizePhoneNumber } from '../utils/helpers.js';
import { q, one, nowMs } from '../db.js';
import { getSettings, getSmsSettings } from '../ai/repos.js';
import { resolveCustomer } from '../langchain/customerState.js';
import { id } from '../utils/ids.js';

export const agentRouter = Router();

/* ─────────────────────────────────────────────────────────────
 * Settings helpers
 * ───────────────────────────────────────────────────────────── */

const DEFAULT_AUTO_REPLY =
  'Thanks for your message. Our team will get back to you shortly.';

/**
 * Load both settings rows in one round-trip.
 * Returns normalized booleans regardless of how the DB stores them
 * (the migration mixes INTEGER 0/1 and BOOLEAN columns).
 */
async function loadMessagingSettings() {
  const [smsRow, aiRow] = await Promise.all([
    one(
      `SELECT id, auto_reply_enabled, auto_reply_message,
              notification_enabled, max_messages_per_day
         FROM sms_settings
        WHERE tenant_id = app_tenant() AND deleted_at IS NULL
        LIMIT 1`,
    ).catch(() => null),
    one(
      `SELECT id, enabled, auto_respond, fallback_message
         FROM ai_settings
        WHERE tenant_id = app_tenant() AND deleted_at IS NULL
        LIMIT 1`,
    ).catch(() => null),
  ]);

  const rawAutoReply = (smsRow?.auto_reply_message || '').trim();

  return {
    sms: {
      found: !!smsRow,
      autoReplyEnabled: toBool(smsRow?.auto_reply_enabled, false),
      // IMPORTANT: keep null when the admin hasn't configured a message,
      // so the caller can decide whether to send anything at all.
      autoReplyMessage: rawAutoReply || null,
      defaultAutoReplyMessage: DEFAULT_AUTO_REPLY,
      notificationEnabled: toBool(smsRow?.notification_enabled, true),
      maxPerDay: Number(smsRow?.max_messages_per_day ?? 100),
    },
    ai: {
      found: !!aiRow,
      enabled: toBool(aiRow?.enabled, true),
      autoRespond: toBool(aiRow?.auto_respond, false),
      fallbackMessage: (aiRow?.fallback_message || '').trim() || null,
    },
  };
}

function toBool(v, fallback = false) {
  if (v == null) return fallback;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = String(v).trim().toLowerCase();
  if (['true', 't', '1', 'yes', 'y', 'on'].includes(s)) return true;
  if (['false', 'f', '0', 'no', 'n', 'off', ''].includes(s)) return false;
  return fallback;
}

/* ─────────────────────────────────────────────────────────────
 * SMS persistence helpers
 * ───────────────────────────────────────────────────────────── */

async function persistInboundSms({ phone, text, customerId }) {
  const t = nowMs();
  try {
    let conv = await one(
      `SELECT id FROM sms_conversations
        WHERE contact_number = $1 AND deleted_at IS NULL
        LIMIT 1`,
      [sanitizePhoneNumber(phone)],
    );

    let conversationId = conv?.id;
    if (!conversationId) {
      conversationId = id('conv');
      await q(
        `INSERT INTO sms_conversations
           (id, customer_id, contact_number, contact_name,
            last_message, last_message_time, unread_count,
            status, created_at, updated_at)
         VALUES ($1,$2,$3,NULL,$4,$5,1,'active',$5,$5)`,
        [conversationId, customerId || null, sanitizePhoneNumber(phone), text, t],
      );
    } else {
      await q(
        `UPDATE sms_conversations
            SET last_message = $1,
                last_message_time = $2,
                unread_count = COALESCE(unread_count, 0) + 1,
                updated_at = $2
          WHERE id = $3`,
        [text, t, conversationId],
      );
    }

    // const messageId = id('sms');
    // await q(
    //   `INSERT INTO sms_messages
    //      (id, conversation_id, customer_id, contact_number,
    //       direction, message, status, created_at, updated_at)
    //    VALUES ($1,$2,$3,$4,'in',$5,'received',$6,$6)`,
    //   [messageId, conversationId, customerId || null, sanitizePhoneNumber(phone), text, t],
    // );

    // Inbound rows are written by the GSM worker; this route only updates the conversation.
    return { conversationId, messageId: null };
  } catch (e) {
    log.error?.('persistInboundSms failed', e);
    return { conversationId: null, messageId: null };
  }
}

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

/* ─────────────────────────────────────────────────────────────
 * POST /api/agent/chat
 * ───────────────────────────────────────────────────────────── */
agentRouter.post('/chat', async (req, res) => {
  try {
    const {
      session_id,
      contact_number,
      conversation_id,
      customer_id,
      message,
      scope: requested_scope,
      options,
      overrides,
      return_trace = true,
    } = req.body || {};

    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ ok: false, error: 'message is required' });
    }

    const mergedOverrides = { ...(options || {}), ...(overrides || {}) };

    const result = await runTurn({
      sessionId: session_id || null,
      contactNumber: contact_number ? sanitizePhoneNumber(contact_number) : null,
      conversationId: conversation_id || null,
      customerId: customer_id || null,
      userText: message.trim(),
      requestedScope: requested_scope || null,
      overrides: mergedOverrides,
      returnTrace: return_trace,
    });

    return res.json({
      ...result,
      ok: !result?.error,
      session_id: result?.session?.id || session_id || null,
    });
  } catch (e) {
    log.error('POST /api/agent/chat failed', e);
    return res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

/* ─────────────────────────────────────────────────────────────
 * POST /api/agent/sms/inbound
 *
 * Decision flow (AI first, then SMS-level gates):
 *
 *   1. If ai_settings.enabled = FALSE
 *        → send sms_settings.auto_reply_message (if configured)
 *        → reason = 'ai_disabled'
 *        → If no auto_reply_message is configured → do not reply
 *          reason = 'ai_disabled_no_auto_reply'
 *
 *   2. AI is enabled:
 *      2a. If sms_settings.auto_reply_enabled = FALSE
 *          → persist inbound only, do not reply
 *          reason = 'sms_auto_reply_disabled'
 *
 *      2b. If ai_settings.auto_respond = FALSE
 *          → persist inbound only, do not reply (human handoff)
 *          reason = 'ai_auto_respond_disabled'
 *
 *      2c. Otherwise run the agent and reply
 *          reason = 'agent_reply' (or 'agent_error' on failure)
 * ───────────────────────────────────────────────────────────── */
export async function handleInboundSms(req, res, { worker = false } = {}) {
  try {
    const {
      from,
      text,
      conversation_id,
      messageId: inboundMessageId,
      customer_id,
      session_id,
      scope,
      options,
      overrides,
    } = req.body || {};

    const phone = sanitizePhoneNumber(from);
    if (!phone) {
      return res.status(400).json({ ok: false, error: 'from is required' });
    }
    if (!text || !String(text).trim()) {
      return res.status(400).json({ ok: false, error: 'text is required' });
    }

    const message = String(text).trim();

    const { conversationId, messageId } = worker
      ? { conversationId: null, messageId: inboundMessageId || null }
      : await persistInboundSms({ phone, text: message, customerId: customer_id || null });
    const settings = worker ? await loadWorkerMessagingSettings() : await loadMessagingSettings();
    const customer = worker ? (await resolveCustomer({ contactNumber: phone })).customer : null;
    const customerId = customer_id || customer?.id || null;
    const baseResponse = {
      session_id: session_id || null,
      ...(worker ? { training_mode: settings.trainingMode } : { conversation_id: conversationId || conversation_id || null }),
      settings: {
        ai_enabled: settings.ai.enabled,
        ...(!worker && { ai_auto_respond: settings.ai.autoRespond }),
        sms_auto_reply_enabled: settings.sms.autoReplyEnabled,
        has_auto_reply_message: !!settings.sms.autoReplyMessage,
      },
    };

    /* ── Gate 1: AI disabled ──────────────────────────────────
     * Preferred behavior: fall back to the configured auto-reply
     * message so the customer still gets acknowledgment.
     * If no auto-reply message exists, stay silent.
     */
    if (!settings.ai.enabled) {
      const autoReply = settings.sms.autoReplyMessage;

      if (autoReply) {
        const outboundId = await persistOutboundSms({
          conversationId,
          customerId,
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

    /* ── Gate 2a: SMS-level auto reply disabled ─────────────── */
    if (!settings.sms.autoReplyEnabled) {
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

    /* ── Gate 2b: AI on but auto-respond off (human handoff) ── */
    if (!settings.ai.autoRespond) {
      log.info?.(`sms/inbound from=${phone} skipped reason=ai_auto_respond_disabled`);
      return res.json({
        ok: true,
        replied: false,
        reason: 'ai_auto_respond_disabled',
        response_text: null,
        message_id: messageId,
        ...baseResponse,
      });
    }

    /* ── Gate 2c: Run the agent ─────────────────────────────── */
    const mergedOverrides = { ...(options || {}), ...(overrides || {}) };

    let result;
    try {
      result = await runTurn({
        channel: 'sms',
        sessionId: session_id || null,
        contactNumber: phone,
        conversationId: worker ? null : conversationId || conversation_id || null,
        customerId,
        text: message,
        requestedScope: scope || null,
        overrides: mergedOverrides,
        returnTrace: !worker || options?.return_trace !== false,
      });
    } catch (agentErr) {
      log.error('sms/inbound agent failed', agentErr);
      // Even when the agent errors, honor the fallback reply contract.
      const reply = worker ? settings.sms.defaultAutoReplyMessage
        : settings.sms.autoReplyMessage || settings.sms.defaultAutoReplyMessage;

      const outboundId = await persistOutboundSms({
        conversationId,
        customerId,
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

    const replyText =
      result?.response || result?.reply || result?.message || null;

    if (replyText) {
      await persistOutboundSms({
        conversationId,
        customerId,
        phone,
        text: replyText,
      });
    }

    return res.json({
      ...result,
      ok: !result?.error,
      replied: !!replyText,
      reason: result?.error ? 'agent_error' : result?.held_for_review ? 'held_for_review' : 'agent_reply',
      response_text: replyText,
      ...(worker ? baseResponse : {
        debug: { scope: result?.scope ?? null, intent: result?.intent || result?.next_intent || null },
        session_id: result?.session?.id || session_id || null,
        conversation_id: conversationId || conversation_id || null,
        settings: baseResponse.settings,
      }),
    });
  } catch (e) {
    log.error('POST /api/agent/sms/inbound failed', e);
    return res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
}

async function loadWorkerMessagingSettings() {
  const ai = await getSettings();
  const sms = await getSmsSettings();
  return {
    ai: { enabled: ai.enabled, autoRespond: true },
    sms: { autoReplyEnabled: sms.auto_reply_enabled, autoReplyMessage: sms.auto_reply_message,
      defaultAutoReplyMessage: ai.auto_reply_message || ai.defaultauto_reply_message },
    trainingMode: ai.training_mode === true,
  };
}

agentRouter.post('/sms/inbound', (req, res) => handleInboundSms(req, res));


/* ─────────────────────────────────────────────────────────────
 * POST /api/agent/chat/regenerate
 * ───────────────────────────────────────────────────────────── */
agentRouter.post('/chat/regenerate', async (req, res) => {
  try {
    const { session_id, message_id, options, overrides } = req.body || {};
    if (!session_id || !message_id) {
      return res.status(400).json({ error: 'session_id and message_id required' });
    }

    const orig = await one(
      `SELECT * FROM ai_messages
        WHERE id = $1 AND session_id = $2
          AND direction = 'out' AND deleted_at IS NULL`,
      [message_id, session_id],
    );
    if (!orig) {
      return res.status(400).json({ error: 'invalid target message' });
    }

    const inbound = await one(
      `SELECT * FROM ai_messages
        WHERE session_id = $1 AND direction = 'in'
          AND created_at < $2 AND deleted_at IS NULL
        ORDER BY created_at DESC LIMIT 1`,
      [session_id, orig.created_at],
    );
    if (!inbound) {
      return res.status(400).json({ error: 'no inbound to regenerate from' });
    }

    await q(
      `UPDATE ai_messages SET deleted_at = $1, updated_at = $1 WHERE id = $2`,
      [nowMs(), orig.id],
    );

    const mergedOverrides = { ...(options || {}), ...(overrides || {}) };

    const result = await runTurn({
      sessionId: session_id,
      contactNumber: orig.contact_number,
      conversationId: orig.conversation_id,
      customerId: orig.customer_id,
      userText: inbound.message.trim(),
      overrides: mergedOverrides,
      returnTrace: true,
    });

    return res.json({ ...result, ok: !result?.error, session_id });
  } catch (e) {
    log.error('POST /api/agent/chat/regenerate failed', e);
    return res.status(500).json({ error: e?.message || String(e) });
  }
});

/* ─────────────────────────────────────────────────────────────
 * GET /api/agent/tools
 * ───────────────────────────────────────────────────────────── */
agentRouter.get('/tools', async (_req, res) => {
  try {
    const catalog = toolsCatalog();
    return res.json({
      ok: true,
      count: catalog.length,
      tools: catalog.map((t) => ({
        name: t.name,
        description: t.description,
        requires: t.requires || [],
        write: !!t.write,
      })),
    });
  } catch (e) {
    log.error('GET /api/agent/tools failed', e);
    return res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

/* ─────────────────────────────────────────────────────────────
 * GET /api/agent/sessions/:id
 * ───────────────────────────────────────────────────────────── */
agentRouter.get('/sessions/:id', async (req, res) => {
  try {
    const row = await one(`SELECT * FROM ai_sessions WHERE id = $1`, [req.params.id]);
    if (!row) return res.status(404).json({ ok: false, error: 'not found' });
    return res.json({ ok: true, session: row });
  } catch (e) {
    log.error('GET /api/agent/sessions/:id failed', e);
    return res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

/* ─────────────────────────────────────────────────────────────
 * GET /api/agent/sessions/:id/messages
 * ───────────────────────────────────────────────────────────── */
agentRouter.get('/sessions/:id/messages', async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const raw = await q(
      `SELECT id, direction, message, intent, stage, pass_no, parent_id, meta, created_at
         FROM ai_messages
        WHERE session_id = $1 AND deleted_at IS NULL
        ORDER BY created_at DESC LIMIT $2`,
      [req.params.id, limit],
    );
    const rows = raw.rows || raw || [];
    return res.json({ ok: true, messages: rows.reverse() });
  } catch (e) {
    log.error('GET /api/agent/sessions/:id/messages failed', e);
    return res.status(500).json({ ok: false, error: e?.message || String(e) });
  }
});

export default agentRouter;