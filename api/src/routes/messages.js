// src/routes/messages.js
import { Router } from 'express';
import { q, one, nowMs, newId } from '../db.js';
import { embed } from '../ollama.js';
import { buildRagDocument, buildRagPrefix, EMBED_SCHEMA_VERSION } from '../langchain/retrieve.js';

export const messagesRouter = Router();

/* ── GET /messages ───────────────────────────────────────── */
messagesRouter.get('/messages', async (req, res, next) => {
  try {
    const sessionId = req.query.session_id || null;
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const rows = await q(
      `SELECT id, session_id, direction, message, intent, stage, pass_no,
              parent_id, meta, created_at
         FROM ai_messages
        WHERE deleted_at IS NULL
          AND ($1::text IS NULL OR session_id = $1)
        ORDER BY created_at DESC
        LIMIT $2`,
      [sessionId, limit],
    );
    res.json((rows?.rows || rows || []).reverse());
  } catch (e) { next(e); }
});

/* POST /messages/:id/feedback lives in learning.js (records feedback and proposals). */

/* ── POST /messages/:id/promote ──────────────────────────── */
messagesRouter.post('/messages/:id/promote', async (req, res, next) => {
  try {
    const msg = await one(
      `SELECT * FROM ai_messages WHERE id=$1 AND deleted_at IS NULL LIMIT 1`,
      [req.params.id],
    );
    if (!msg) return res.status(404).json({ error: 'message not found' });

    const body = req.body || {};

    // Determine user_text: prefer explicit override, else use the paired inbound.
    let userText = body.user_text;
    if (!userText) {
      const inbound = await one(
        `SELECT message FROM ai_messages
          WHERE session_id=$1 AND direction='in'
            AND created_at <= $2 AND deleted_at IS NULL
          ORDER BY created_at DESC LIMIT 1`,
        [msg.session_id, msg.created_at],
      );
      userText = inbound?.message || '';
    }

    const intent = body.intent || msg.intent || null;
    const scope = body.scope || 'general';
    const kind = body.kind || 'example';
    const prevIntent = body.transitions?.prev ?? null;
    const currentIntent = body.transitions?.current ?? intent;
    const nextIntent = body.transitions?.next ?? null;

    // Skip if already promoted
    const existing = await one(
      `SELECT id FROM ai_training WHERE source_message_id=$1 LIMIT 1`,
      [msg.id],
    );
    if (existing) {
      return res.status(409).json({
        error: 'already promoted',
        id: existing.id,
      });
    }

    const embedText = buildRagDocument({
      scope,
      kind,
      prevIntent,
      currentIntent,
      nextIntent,
      intent,
      userText,
      responseText: msg.direction === 'out' ? msg.message : null,
    });

    const setting = await one(`SELECT embed_model FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`);
    const embedded = await embed(embedText, setting?.embed_model || null);
    const vector = Array.isArray(embedded) ? embedded : embedded?.vector;
    if (!Array.isArray(vector) || !vector.length) {
      throw new Error('embedding returned no vector');
    }
    const vectorLiteral = `[${vector.join(',')}]`;

    const rowId = newId('trn');
    const ts = nowMs();

    await q(
      `INSERT INTO ai_training
         (id, intent, scope, dialect, kind,
          user_text, response_text, context_text,
          prev_intent, current_intent, next_intent, rag_prefix, embed_text,
          embedding,
          source, source_message_id, quality, is_active,
          metadata, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,
               $6,$7,$8,
               $9,$10,$11,$12,$13,
               $14::vector,
               $15,$16,$17,TRUE,
               $18::jsonb,$19,$19)`,
      [
        rowId,
        intent,
        scope,
        body.dialect || 'any',
        kind,
        userText,
        msg.direction === 'out' ? msg.message : (body.response_template || null),
        body.context_text || null,
        prevIntent,
        currentIntent,
        nextIntent,
        buildRagPrefix({ scope, prevIntent, currentIntent, nextIntent, kind }),
        embedText,
        vectorLiteral,
        'message_promote',
        msg.id,
        Number(body.quality ?? 1.0),
        JSON.stringify({
          promoted_from: msg.id,
          session_id: msg.session_id,
          promoted_at: ts,
          rag_schema: EMBED_SCHEMA_VERSION,
          rag_prefix: buildRagPrefix({ scope, prevIntent, currentIntent, nextIntent, kind }),
        }),
        ts,
      ],
    );

    // Tag the message
    const meta = parseJson(msg.meta) || {};
    meta.promoted = { id: rowId, kind };
    await q(
      `UPDATE ai_messages SET meta=$1::jsonb, updated_at=$2 WHERE id=$3`,
      [JSON.stringify(meta), ts, msg.id],
    );

    res.status(201).json({ id: rowId, kind, scope, intent });
  } catch (e) { next(e); }
});

/* ── PATCH /messages/:id ─────────────────────────────────── */
messagesRouter.patch('/messages/:id', async (req, res, next) => {
  try {
    const { message, intent, stage } = req.body || {};
    const fields = [];
    const values = [];
    let i = 1;
    if (typeof message === 'string') { fields.push(`message=$${i++}`); values.push(message); }
    if (typeof intent === 'string' || intent === null) { fields.push(`intent=$${i++}`); values.push(intent); }
    if (typeof stage === 'string' || stage === null) { fields.push(`stage=$${i++}`); values.push(stage); }
    if (!fields.length) return res.status(400).json({ error: 'no fields' });

    fields.push(`edited_at=$${i++}`); values.push(nowMs());
    fields.push(`updated_at=$${i++}`); values.push(nowMs());
    values.push(req.params.id);

    await q(
      `UPDATE ai_messages SET ${fields.join(', ')}
        WHERE id=$${i} AND deleted_at IS NULL`,
      values,
    );
    const row = await one(`SELECT * FROM ai_messages WHERE id=$1`, [req.params.id]);
    res.json(row);
  } catch (e) { next(e); }
});

/* ── DELETE /messages/:id (soft) ─────────────────────────── */
messagesRouter.delete('/messages/:id', async (req, res, next) => {
  try {
    const ts = nowMs();
    await q(
      `UPDATE ai_messages SET deleted_at=$1, updated_at=$1 WHERE id=$2`,
      [ts, req.params.id],
    );
    res.status(204).end();
  } catch (e) { next(e); }
});

messagesRouter.post('/playground/messages/:id/edit', async (req, res) => {
  const { id } = req.params;
  const { message, reason } = req.body || {};
  if (!message?.trim()) return res.status(400).json({ ok: false, error: 'message required' });

  const orig = await one(`SELECT * FROM ai_messages WHERE id = $1`, [id]);
  if (!orig) return res.status(404).json({ ok: false, error: 'not found' });

  const revisionId = newId('msg_rev');
  const now = nowMs();

  await q(
    `INSERT INTO ai_messages
       (id, conversation_id, session_id, customer_id, contact_number, direction,
        message, intent, meta, stage, pass_no, parent_id, edited_at,
        created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$14)`,
    [
      revisionId, orig.conversation_id, orig.session_id, orig.customer_id,
      orig.contact_number, orig.direction, message.trim(), orig.intent,
      JSON.stringify({ ...(orig.meta || {}), edit_reason: reason || null, edited_from: id }),
      orig.stage, (orig.pass_no || 1) + 1, orig.id, now, now,
    ],
  );

  return res.json({ ok: true, id: revisionId, revision_id: revisionId });
});

function parseJson(v) {
  if (!v) return {};
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return {}; }
}
