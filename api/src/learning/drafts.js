// src/learning/drafts.js
// Guided mode: an SMS reply is held as a draft until an operator sends it
// as-is or corrects it. A correction becomes a labeled training row.
import { q, one, newId, nowMs, tx } from '../db.js';
import { log } from '../logger.js';

export async function holdReply({ result, userText, contactNumber, customerId, conversationId }) {
  const id = newId('drf');
  const t = nowMs();
  await q(
    `INSERT INTO ai_reply_drafts
       (id, session_id, outbound_message_id, conversation_id, contact_number, customer_id, user_text,
        draft_reply, predicted_intent, prev_intent, next_intent, scope, confidence, slots, tool_runs,
        created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$16)`,
    [id, result?.session?.id || null, result?.outbound?.id || null, conversationId || null,
      contactNumber || null, customerId || null, userText, result?.reply || null,
      result?.intent || null, result?.details?.intent?.previous || result?.session?.prev_intent || null,
      result?.next_intent || null, result?.scope || null, result?.confidence ?? null,
      JSON.stringify(result?.slots || {}),
      JSON.stringify((result?.tool_runs || []).map((r) => ({ tool: r.tool, ok: r.ok !== false, args: r.call?.args || {} }))),
      t],
  );
  return id;
}

export async function listDrafts({ status = 'pending', limit = 100 } = {}) {
  return q(`SELECT * FROM ai_reply_drafts WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at ASC LIMIT $2`,
    [status, Math.min(Number(limit) || 100, 500)]);
}

/**
 * Send a held reply, optionally corrected. Queues an outgoing SMS row for the
 * GSM worker. A changed reply or intent writes a labeled ai_training row.
 */
export async function sendDraft(id, { reply = null, intent = null, reviewer, trainer = defaultTrainer }) {
  const d = await one(`SELECT * FROM ai_reply_drafts WHERE id = $1`, [id]);
  if (!d) return { ok: false, status: 404, error: 'draft not found' };
  if (d.status !== 'pending') return { ok: false, status: 409, error: `draft already ${d.status}` };
  const finalReply = String(reply ?? d.draft_reply ?? '').trim();
  if (!finalReply) return { ok: false, status: 400, error: 'reply is empty' };
  const finalIntent = intent || d.predicted_intent;
  const corrected = finalReply !== (d.draft_reply || '') || finalIntent !== d.predicted_intent;
  const t = nowMs();
  const smsId = newId('sms');

  await tx(async (c) => {
    const claimed = await c.query(
      `UPDATE ai_reply_drafts SET status = $2, final_reply = $3, final_intent = $4, reviewer = $5, sms_message_id = $6, updated_at = $7
        WHERE id = $1 AND status = 'pending' RETURNING id`,
      [id, corrected ? 'corrected' : 'sent', finalReply, finalIntent, reviewer, d.contact_number ? smsId : null, t]);
    if (!claimed.rowCount) throw Object.assign(new Error('draft already handled'), { status: 409 });
    if (d.contact_number) {
      await c.query(
        `INSERT INTO sms_messages (id, conversation_id, customer_id, contact_number, direction, message, is_flash, status, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'outgoing',$5,0,'pending',$6,$6)`,
        [smsId, d.conversation_id, d.customer_id, d.contact_number, finalReply, t]);
    }
    if (d.outbound_message_id) {
      await c.query(`UPDATE ai_messages SET message = $2, intent = $3, updated_at = $4 WHERE id = $1`,
        [d.outbound_message_id, finalReply, finalIntent, t]);
    }
  });

  let trainingId = null;
  if (corrected) {
    try {
      trainingId = await trainer({
        intent: finalIntent, scope: d.scope || 'general', kind: 'promoted', userText: d.user_text,
        responseText: finalReply, prevIntent: d.prev_intent, nextIntent: d.next_intent,
        slots: d.slots || null, source: 'guided_review',
      });
    } catch (e) {
      log.warn('[learning] training row for corrected draft failed', e?.message);
    }
  }
  return { ok: true, status: 200, corrected, sms_message_id: d.contact_number ? smsId : null, training_id: trainingId };
}

export async function discardDraft(id, { reviewer }) {
  const row = await one(
    `UPDATE ai_reply_drafts SET status = 'discarded', reviewer = $2, updated_at = $3 WHERE id = $1 AND status = 'pending' RETURNING id`,
    [id, reviewer, nowMs()]);
  return !!row;
}

async function defaultTrainer(row) {
  const { upsertTraining } = await import('../langchain/retrieve.js');
  return upsertTraining(row);
}
