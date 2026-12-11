// Review: one inbox (Studio v2 §7). Four tables feed it, each read into one item shape with
// one status model, so the Studio lists them together and filters by source and status:
//
//   training   proposals a Training turn drafted (intent, procedure, template)   ai_intent_proposals (origin agent)
//   unplaced   messages the agent could not place, grouped by cluster           ai_intent_proposals (origin agent)
//   held       Guided Train Mode replies waiting to be sent                      ai_reply_drafts
//   pick       trainer picks: intent, preferred or corrected reply              ai_intent_proposals (origin person, pick set)
//   rating     thumbs and corrections on replies                                ai_message_feedback
//
// status: open (waiting for someone) · approved (it changed the agent or was sent) · rejected.
// Sessions (§7.1): a turn removed from learning is listed in ai_learning_exclusions; what was
// learned only from it is switched off and its open proposals and picks are closed.
import { q, one, nowMs, tx } from '../db.js';
import { turnSql } from '../turns/turnRecord.js';

export const SOURCES = ['training', 'unplaced', 'held', 'pick', 'rating'];
export const STATUSES = ['open', 'done', 'approved', 'rejected'];

const PROPOSAL_STATUS = { pending: 'open', ready: 'open', evaluating: 'open', eval_failed: 'open', approved: 'approved', merged: 'approved', rejected: 'rejected' };
const HELD_STATUS = { pending: 'open', sent: 'approved', corrected: 'approved', discarded: 'rejected' };
const PICK_STATUS = { pending: 'open', approved: 'approved', rejected: 'rejected' };

const num = (v) => (v == null ? null : Number(v));

/** A proposal row (one per cluster) as an inbox item. Pure. */
export function proposalItem(p) {
  const proposal = p.suggested?.proposal || null;
  const training = Boolean(proposal) || p.source === 'free_mode';
  return {
    id: `proposal:${p.id}`, kind: 'proposal', ref: { type: 'proposal', id: p.id },
    source: training ? 'training' : 'unplaced',
    status: PROPOSAL_STATUS[p.status] || 'open', raw_status: p.status,
    title: proposal ? `${proposal.kind === 'improvement' ? 'Improve' : 'New intent'}: ${proposal.name}` : (p.suggested_name || 'Unplaced message'),
    text: p.utterance, reply: null,
    intent: proposal?.name || p.intent_name || null,
    confidence: num(p.confidence), count: Number(p.cluster_size || 1),
    drafted: Boolean(p.suggested?.intent_draft),
    proposal_kind: proposal?.kind || null,
    session_id: p.session_id, message_id: p.message_id,
    created_at: Number(p.created_at), updated_at: Number(p.updated_at),
  };
}

export function heldItem(d) {
  return {
    id: `held:${d.id}`, kind: 'held', ref: { type: 'held', id: d.id },
    source: 'held', status: HELD_STATUS[d.status] || 'open', raw_status: d.status,
    title: d.predicted_intent ? `Held reply · ${d.predicted_intent}` : 'Held reply',
    text: d.user_text, reply: d.final_reply || d.draft_reply,
    intent: d.final_intent || d.predicted_intent, confidence: num(d.confidence), count: 1,
    session_id: d.session_id, message_id: d.outbound_message_id,
    created_at: Number(d.created_at), updated_at: Number(d.updated_at),
  };
}

const PICK_TITLE = { intent_example: 'Intent pick', preferred_reply: 'Preferred reply', reply_correction: 'Corrected reply' };

export function pickItem(s) {
  return {
    id: `pick:${s.id}`, kind: 'suggestion', ref: { type: 'suggestion', id: s.id },
    source: 'pick', status: PICK_STATUS[s.status] || 'open', raw_status: s.status,
    title: `${PICK_TITLE[s.kind] || 'Pick'}${s.intent ? ` · ${s.intent}` : ''}`,
    text: s.utterance, reply: s.response_text || null, intent: s.intent, confidence: null, count: 1,
    pick_kind: s.kind,
    session_id: s.session_id, message_id: s.message_id,
    created_at: Number(s.created_at), updated_at: Number(s.updated_at),
  };
}

export function ratingItem(f) {
  return {
    id: `rating:${f.id}`, kind: 'rating', ref: { type: 'rating', id: f.id },
    source: 'rating', status: f.saved ? 'approved' : 'open', raw_status: f.feedback,
    title: f.feedback === 'up' ? 'Rated good' : f.feedback === 'down' ? 'Rated bad' : 'Corrected',
    text: f.user_text, reply: f.corrected_reply || f.reply, intent: f.corrected_intent || f.intent, confidence: null, count: 1,
    rating: f.feedback, note: f.note || null,
    session_id: f.session_id, message_id: f.message_id,
    created_at: Number(f.updated_at), updated_at: Number(f.updated_at),
  };
}

/**
 * The inbox: newest first, open items before closed ones.
 * @param {{ source?: string|null, status?: string|null, limit?: number }} f
 */
export async function inbox({ source = null, status = 'open', limit = 200 } = {}) {
  const want = (s) => !source || source === s;
  const lim = Math.min(Math.max(Number(limit) || 200, 1), 500);
  const items = [];
  if (want('training') || want('unplaced')) {
    // One row per cluster: the newest member stands for it.
    const rows = await q(
      `SELECT DISTINCT ON (COALESCE(cluster_id, id)) *
         FROM ai_intent_proposals WHERE pick IS NULL
        ORDER BY COALESCE(cluster_id, id), created_at DESC`);
    items.push(...rows.map(proposalItem));
  }
  if (want('held')) items.push(...(await q(`SELECT * FROM ai_reply_drafts ORDER BY created_at DESC LIMIT 500`)).map(heldItem));
  if (want('pick')) items.push(...(await q(`SELECT *, pick AS kind, intent_name AS intent FROM ai_intent_proposals WHERE origin = 'person' AND pick IS NOT NULL ORDER BY created_at DESC LIMIT 500`)).map(pickItem));
  if (want('rating')) {
    const rows = await q(
      `SELECT f.*, m.message AS reply, m.intent,
              (SELECT i.message FROM ai_messages i
                WHERE i.session_id = m.session_id AND i.direction = 'in' AND i.created_at <= m.created_at AND i.deleted_at IS NULL
                ORDER BY i.created_at DESC LIMIT 1) AS user_text,
              EXISTS (SELECT 1 FROM ai_training t WHERE t.source_message_id = f.message_id AND t.deleted_at IS NULL) AS saved
         FROM ai_message_feedback f JOIN ai_messages m ON m.id = f.message_id
        ORDER BY f.updated_at DESC LIMIT 500`);
    items.push(...rows.map(ratingItem));
  }
  const excluded = new Set((await q(`SELECT message_id FROM ai_learning_exclusions`)).map((r) => r.message_id));
  for (const it of items) it.excluded = Boolean(it.message_id && excluded.has(it.message_id));
  // Marked done by a reviewer: an open item leaves the open list (approved and rejected stay as they are).
  const done = new Map((await q(`SELECT item_id, done_by, done_at FROM ai_review_done`)).map((r) => [r.item_id, r]));
  for (const it of items) {
    const d = done.get(it.id);
    if (d && it.status === 'open') Object.assign(it, { status: 'done', done_by: d.done_by, done_at: Number(d.done_at) });
  }

  const counts = { source: Object.fromEntries(SOURCES.map((s) => [s, 0])), status: Object.fromEntries(STATUSES.map((s) => [s, 0])) };
  for (const it of items) {
    counts.status[it.status] += 1;
    if (!status || it.status === status) counts.source[it.source] += 1;
  }
  const shown = items
    .filter((it) => (!source || it.source === source) && (!status || it.status === status))
    .sort((a, b) => b.created_at - a.created_at)
    .slice(0, lim);
  return { items: shown, counts };
}

/** Mark inbox items done (or open again). Ids are inbox ids like "rating:abc". */
export async function setDone(ids, { done = true, by = null } = {}) {
  const list = [...new Set((ids || []).map(String).filter((id) => /^[a-z]+:[A-Za-z0-9_.:-]{1,120}$/.test(id)))].slice(0, 500);
  if (!list.length) return { changed: 0 };
  const rows = done
    ? await q(`INSERT INTO ai_review_done (item_id, done_by, done_at) SELECT unnest($1::text[]), $2, $3
                ON CONFLICT (tenant_id, item_id) DO NOTHING RETURNING item_id`, [list, by, Date.now()])
    : await q(`DELETE FROM ai_review_done WHERE item_id = ANY($1) RETURNING item_id`, [list]);
  return { changed: rows.length };
}

/* ── Sessions: include or remove turns from learning (§7.1) ─── */

/** A session's turns with whether each is removed from learning. */
export async function sessionTurns(sessionId) {
  const rows = await q(
    `SELECT m.id, m.parent_id, m.direction, m.message, m.intent, m.created_at, ${turnSql.channel} AS channel,
            (x.message_id IS NOT NULL) AS excluded, x.reason
       FROM ai_messages m LEFT JOIN ai_learning_exclusions x ON x.message_id = m.id
      WHERE m.session_id = $1 AND m.deleted_at IS NULL
      ORDER BY m.created_at, m.direction DESC`, [sessionId]);
  return rows.map((r) => ({ ...r, created_at: Number(r.created_at) }));
}

/** Recent sessions with their turn count and how many turns are removed from learning. */
export async function recentSessions({ limit = 50, channel = null } = {}) {
  return q(
    `SELECT m.session_id AS id, min(m.created_at)::bigint AS started_at, max(m.created_at)::bigint AS last_at,
            count(*) FILTER (WHERE m.direction = 'in')::int AS turns,
            count(x.message_id) FILTER (WHERE m.direction = 'in')::int AS excluded,
            (array_agg(m.message ORDER BY m.created_at) FILTER (WHERE m.direction = 'in'))[1] AS first_message,
            max(${turnSql.channel}) AS channel
       FROM ai_messages m LEFT JOIN ai_learning_exclusions x ON x.message_id = m.id
      WHERE m.session_id IS NOT NULL AND m.deleted_at IS NULL
      GROUP BY m.session_id
     HAVING $2::text IS NULL OR max(${turnSql.channel}) = $2
      ORDER BY max(m.created_at) DESC LIMIT $1`, [Math.min(Number(limit) || 50, 200), channel]);
}

/** The message and its other half (a reply's customer message, or a message's replies). */
async function turnIds(messageId) {
  const m = await one(`SELECT id, parent_id FROM ai_messages WHERE id = $1 AND deleted_at IS NULL`, [messageId]);
  if (!m) return null;
  const ids = new Set([m.id]);
  if (m.parent_id) ids.add(m.parent_id);
  for (const r of await q(`SELECT id FROM ai_messages WHERE parent_id = ANY($1::text[]) AND deleted_at IS NULL`, [[...ids]])) ids.add(r.id);
  return [...ids];
}

/**
 * Remove turns from learning, or put them back. Removing one switches off memory learned only
 * from those messages and closes their open proposals and picks; putting it back switches that
 * memory on again (proposals and picks stay closed).
 * @returns {{ ok: boolean, messages: number, memory: number, proposals: number, picks: number }}
 */
export async function setExcluded(messageIds, { excluded, reason = null, by = null, sessionId = null } = {}) {
  const ids = [...new Set(messageIds)].filter(Boolean);
  if (!ids.length) return { ok: true, messages: 0, memory: 0, proposals: 0, picks: 0 };
  const t = nowMs();
  return tx(async (c) => {
    if (excluded) {
      for (const id of ids) {
        await c.query(
          `INSERT INTO ai_learning_exclusions (message_id, session_id, reason, created_by, created_at)
           VALUES ($1, $2, $3, $4, $5) ON CONFLICT (tenant_id, message_id) DO UPDATE SET reason = EXCLUDED.reason`,
          [id, sessionId, reason, by, t]);
      }
      const memory = await c.query(
        `UPDATE ai_training SET is_active = false,
                metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('excluded_from_learning', true, 'excluded_at', $2::bigint),
                updated_at = $2
          WHERE source_message_id = ANY($1::text[]) AND is_active AND deleted_at IS NULL`, [ids, t]);
      const proposals = await c.query(
        `UPDATE ai_intent_proposals SET status = 'rejected', review_note = 'turn removed from learning', reviewer = $2, updated_at = $3
          WHERE message_id = ANY($1::text[]) AND pick IS NULL AND status IN ('pending', 'ready', 'eval_failed')`, [ids, by, t]);
      const picks = await c.query(
        `UPDATE ai_intent_proposals SET status = 'rejected', review_note = 'turn removed from learning', reviewer = $2, updated_at = $3
          WHERE message_id = ANY($1::text[]) AND pick IS NOT NULL AND status = 'pending'`, [ids, by, t]);
      return { ok: true, messages: ids.length, memory: memory.rowCount, proposals: proposals.rowCount, picks: picks.rowCount };
    }
    await c.query(`DELETE FROM ai_learning_exclusions WHERE message_id = ANY($1::text[])`, [ids]);
    const memory = await c.query(
      `UPDATE ai_training SET is_active = true, metadata = metadata - 'excluded_from_learning' - 'excluded_at', updated_at = $2
        WHERE source_message_id = ANY($1::text[]) AND NOT is_active AND deleted_at IS NULL
          AND metadata->>'excluded_from_learning' = 'true'`, [ids, t]);
    return { ok: true, messages: ids.length, memory: memory.rowCount, proposals: 0, picks: 0 };
  });
}

/** Remove one turn (the message and its reply) from learning, or put it back. */
export async function excludeTurn(messageId, opts) {
  const ids = await turnIds(messageId);
  if (!ids) return { ok: false, status: 404, error: 'message not found' };
  const m = await one(`SELECT session_id FROM ai_messages WHERE id = $1`, [messageId]);
  return setExcluded(ids, { ...opts, sessionId: m?.session_id || null });
}

/** Remove every turn of a session from learning, or put them all back. */
export async function excludeSession(sessionId, opts) {
  const ids = (await q(`SELECT id FROM ai_messages WHERE session_id = $1 AND deleted_at IS NULL`, [sessionId])).map((r) => r.id);
  if (!ids.length) return { ok: false, status: 404, error: 'session not found' };
  return setExcluded(ids, { ...opts, sessionId });
}

/** True when a message is removed from learning. */
export async function isExcluded(messageId) {
  if (!messageId) return false;
  return Boolean(await one(`SELECT 1 FROM ai_learning_exclusions WHERE message_id = $1`, [messageId]).catch(() => null));
}
