// src/routes/sessions.js
import { Router } from 'express';
import { q, one, nowMs } from '../db.js';
import { loadSessionContext, dropSessionContext } from '../runtime/sessionContext.js';
import { buildTurnContext } from '../langchain/turnContext.js';
import { withSessionEdit, staffEditSlots } from '../session/edit.js';

export const sessionsRouter = Router();

/* ── GET /sessions ────────────────────────────────────────── */
sessionsRouter.get('/sessions', async (req, res, next) => {
  try {
    const limit  = Math.min(Number(req.query.limit) || 50, 200);
    const qstr   = String(req.query.q || '').trim();
    const scope  = req.query.scope || null;

    const rows = await q(
      `SELECT id, customer_id, contact_number, conversation_id, dialect,
              current_intent, current_scope, prev_intent, next_intent, next_scope, slots, flow_state,
              awaiting, pending_action, recent_replies, last_stage,
              turn_count, last_confidence, last_active_at, tags, metadata,
              created_at, updated_at
         FROM ai_sessions
        WHERE deleted_at IS NULL
          AND ($1::text IS NULL OR current_scope = $1)
          AND ($2::text = '' OR
               id ILIKE '%'||$2||'%' OR
               contact_number ILIKE '%'||$2||'%' OR
               current_intent ILIKE '%'||$2||'%' OR
               next_intent ILIKE '%'||$2||'%')
        ORDER BY last_active_at DESC NULLS LAST
        LIMIT $3`,
      [scope, qstr, limit],
    );
    res.json(rows?.rows || rows || []);
  } catch (e) { next(e); }
});

/* ── GET /sessions/:id ───────────────────────────────────── */
sessionsRouter.get('/sessions/:id', async (req, res, next) => {
  try {
    const session = await one(
      `SELECT * FROM ai_sessions WHERE id=$1 AND deleted_at IS NULL LIMIT 1`,
      [req.params.id],
    );


    if (!session) return res.status(404).json({ error: 'not found' });

    const messages = await q(
      `SELECT id, conversation_id, session_id, customer_id, contact_number,
              direction, message, intent, stage, pass_no, parent_id,
              meta, created_at, updated_at
         FROM ai_messages
        WHERE session_id = $1 AND deleted_at IS NULL
        ORDER BY created_at ASC
        LIMIT 500`,
      [req.params.id],
    );

    res.json({
      session,
      messages: messages?.rows || messages || [],
    });
  } catch (e) { next(e); }
});

/* ── GET /sessions/:id/context ───────────────────────────── */
// The context the next turn of this session starts from (Studio v2 §4): slot values with
// their source, recent intent frames, earlier tool results with freshness, and where the
// context was read from (redis, memory, postgres or empty).
sessionsRouter.get('/sessions/:id/context', async (req, res, next) => {
  try {
    const session = await one(`SELECT * FROM ai_sessions WHERE id = $1 AND deleted_at IS NULL LIMIT 1`, [req.params.id]);
    if (!session) return res.status(404).json({ ok: false, error: 'not found' });
    const { accum, source } = await loadSessionContext(session);
    const intentRow = session.current_intent
      ? await one(`SELECT name, scope, slot_schema FROM ai_intents WHERE name = $1 AND deleted_at IS NULL AND is_active ORDER BY version DESC NULLS LAST LIMIT 1`, [session.current_intent]).catch(() => null)
      : null;
    res.json({ ok: true, source, context: buildTurnContext({ session, accum, intentRow }) });
  } catch (e) { next(e); }
});

/* ── GET /sessions/:id/messages ──────────────────────────── */
sessionsRouter.get('/sessions/:id/messages', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const rows = await q(
      `SELECT id, conversation_id, session_id, customer_id, contact_number,
              direction, message, intent, stage, pass_no, parent_id,
              meta, created_at, updated_at
         FROM ai_messages
        WHERE session_id = $1 AND deleted_at IS NULL
        ORDER BY created_at ASC
        LIMIT $2`,
      [req.params.id, limit],
    );
    res.json({ messages: rows?.rows || rows || [] });
  } catch (e) { next(e); }
});

/* ── PATCH /sessions/:id ─────────────────────────────────── */
sessionsRouter.patch('/sessions/:id', async (req, res, next) => {
  try {
    const b = req.body || {};
    const allowed = [
      'current_intent', 'current_scope', 'prev_intent', 'next_intent', 'next_scope', 'slots', 'flow_state',
      'awaiting', 'pending_action', 'recent_replies', 'last_stage',
      'turn_count', 'last_confidence', 'dialect', 'tags', 'metadata',
      'contact_number', 'customer_id', 'conversation_id', 'last_active_at',
    ];
    const jsonbCols = new Set(['slots', 'flow_state', 'pending_action', 'metadata']);
    const arrayCols = new Set(['tags', 'recent_replies']);

    const fields = [];
    const values = [];
    let i = 1;

    // Slots go through the ledger (kept as a staff edit, with where each value came from).
    const editsSlots = 'slots' in b && !('flow_state' in b);
    for (const k of allowed) {
      if (!(k in b)) continue;
      if (k === 'slots' && editsSlots) continue;
      let v = b[k];
      if (jsonbCols.has(k)) {
        fields.push(`${k} = $${i++}::jsonb`);
        v = JSON.stringify(v ?? {});
      } else if (arrayCols.has(k)) {
        fields.push(`${k} = $${i++}::text[]`);
        v = Array.isArray(v) ? v : [];
      } else {
        fields.push(`${k} = $${i++}`);
      }
      values.push(v);
    }

    if (!fields.length && !editsSlots) return res.status(400).json({ error: 'no valid fields' });

    fields.push(`updated_at = $${i++}`);
    values.push(nowMs());
    values.push(req.params.id);

    const found = await withSessionEdit(req.params.id, async (s) => {
      if (!s) return false;
      await q(
        `UPDATE ai_sessions SET ${fields.join(', ')}
          WHERE id = $${i} AND deleted_at IS NULL`,
        values,
      );
      if (editsSlots) await staffEditSlots(req.params.id, { slots: b.slots || {} });
      return true;
    });
    if (!found) return res.status(404).json({ error: 'not found' });

    const updated = await one(
      `SELECT * FROM ai_sessions WHERE id=$1 LIMIT 1`,
      [req.params.id],
    );
    res.json(updated);
  } catch (e) { next(e); }
});

/* ── DELETE /sessions/:id (soft) ─────────────────────────── */
/* ── DELETE /sessions/:id (soft, cascades to messages) ───── */
sessionsRouter.delete('/sessions/:id', async (req, res, next) => {
  try {
    const ts = nowMs();
    const sessionId = req.params.id;


    console.log(sessionId, 'SESS')
    // Atomically soft-delete session + messages
    try {

      const sessRes = await q(
        `UPDATE ai_sessions
            SET deleted_at = $1, updated_at = $1
          WHERE id = $2`,
        [ts, sessionId],
      );

      const msgRes = await q(
        `UPDATE ai_messages
            SET deleted_at = $1, updated_at = $1
          WHERE session_id = $2`,
        [ts, sessionId],
      );


      console.log(sessRes, msgRes, sessionId, 'eres')

      if (!sessRes) {
        return res.status(404).json({ error: 'not found' });
      }


      console.log('[sessions] soft-deleted', {
        session_id: sessionId,
        messages_deleted: msgRes?.rowCount ?? 0,
      });

      return res.status(204).end();
    } catch (txErr) {
      throw txErr;
    }
  } catch (e) { next(e); }
});

/* ── POST /sessions/:id/reset (new) ──────────────────────── */
sessionsRouter.post('/sessions/:id/reset', async (req, res, next) => {
  try {

    const ts = nowMs();
    await withSessionEdit(req.params.id, async () => {
    await dropSessionContext(req.params.id);
    await q(
      `UPDATE ai_sessions
          SET current_intent = NULL,
              current_scope  = NULL,
              prev_intent    = NULL,
              next_intent    = NULL,
              next_scope     = NULL,
              slots          = '{}'::jsonb,
              flow_state     = '{}'::jsonb,
              awaiting       = NULL,
              pending_action = NULL,
              recent_replies = '{}'::text[],
              last_stage     = NULL,
              turn_count     = 0,
              last_confidence = NULL,
              updated_at     = $1
        WHERE id = $2 AND deleted_at IS NULL`,
      [ts, req.params.id],
    );
    });
    const updated = await one(
      `SELECT * FROM ai_sessions WHERE id=$1 LIMIT 1`,
      [req.params.id],
    );
    res.json({ ok: true, session: updated });
  } catch (e) { next(e); }
});

/* ── POST /sessions/:id/set-intent (new) ─────────────────── */
sessionsRouter.post('/sessions/:id/set-intent', async (req, res, next) => {
  try {
    const { intent_name, scope } = req.body || {};
    if (!intent_name) return res.status(400).json({ error: 'intent_name required' });

    const intent = await one(
      `SELECT name, scope FROM ai_intents
        WHERE name=$1 AND is_active AND deleted_at IS NULL LIMIT 1`,
      [intent_name],
    );
    if (!intent) return res.status(404).json({ error: 'intent not found' });

    const ts = nowMs();
    await withSessionEdit(req.params.id, () => q(
      `UPDATE ai_sessions
          SET prev_intent   = current_intent,
              current_intent = $1,
              current_scope  = COALESCE($2, current_scope, $3),
              next_intent    = NULL,
              next_scope     = NULL,
              updated_at     = $4
        WHERE id = $5`,
      [intent.name, scope || null, intent.scope, ts, req.params.id],
    ));

    const updated = await one(
      `SELECT * FROM ai_sessions WHERE id=$1 LIMIT 1`,
      [req.params.id],
    );
    res.json({ ok: true, session: updated });
  } catch (e) { next(e); }
});

/* ── POST /sessions/:id/clear-pending ────────────────────── */
sessionsRouter.post('/sessions/:id/clear-pending', async (req, res, next) => {
  try {
    await withSessionEdit(req.params.id, () => q(
      `UPDATE ai_sessions
          SET pending_action = NULL, awaiting = NULL, updated_at = $1
        WHERE id = $2`,
      [nowMs(), req.params.id],
    ));
    res.json({ ok: true });
  } catch (e) { next(e); }
});
