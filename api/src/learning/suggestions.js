// src/learning/suggestions.js
// Trainer picks waiting for an owner or manager to approve (Review → Suggestions).
// A pick is a Proposal whose origin is a person (m020): it lives in ai_intent_proposals with
// origin 'person', kind 'phrasing' or 'reply', and `pick` naming which of the three it is.
//
//   intent_example    "the agent should have picked intent X for this message"
//                     (Playground: Use this intent / Which did you mean?, or an annotation)
//   preferred_reply   the best of the alternative replies for a turn
//   reply_correction  a reply the trainer wrote by hand
//
// Nothing changes memory until approval. Approving:
//   intent_example    adds a phrasing (the classifier's routing memory) and, when the re-run
//                     produced a reply, an example; lowers the quality of the phrasings that
//                     misrouted the turn
//   preferred_reply   adds an example with the picked reply; rates the original reply up when it
//   reply_correction  was the pick, down otherwise (which moves the weight of the examples it used)
//                     and lowers the quality of the knowledge it used when it was corrected
// and returns what changed, so the reviewer sees the effect.
import { q, one, newId, nowMs, currentTenant } from '../db.js';
import { annotateTurn } from '../turns/turnRecord.js';
import { createMemory } from '../memory/store.js';
import { learnedSnapshot, learnedDiff, memoryOfMessage } from '../memory/usage.js';
import { invalidateTenant } from '../runtime/cache.js';
import { sessionDialect } from '../langchain/loopRecord.js';
import { turnFacts } from '../turns/turnRecord.js';

export const KINDS = ['intent_example', 'preferred_reply', 'reply_correction'];
export const QUALITY_STEP = 0.05;
const QUALITY_MIN = 0.2;

const COLUMNS = `id, pick AS kind, status, message_id, session_id, utterance, intent_name AS intent, from_intent, prev_intent, scope, dialect,
  response_text, original_reply, rejected_texts, memory_used, note, created_by, reviewer, review_note, result, created_at, updated_at`;
/** Only a person's picks; other Proposals share the table. */
export const PICKS = `origin = 'person' AND pick IS NOT NULL`;
const proposalKind = (pick) => (pick === 'intent_example' ? 'phrasing' : 'reply');

const shape = (r) => r && ({ ...r, created_at: Number(r.created_at), updated_at: Number(r.updated_at) });

/** The reply, the customer message before it, and the turn's routing and memory. */
export async function turnOf(messageId) {
  const out = await one(
    `SELECT id, session_id, parent_id, direction, message, intent, meta FROM ai_messages WHERE id = $1`, [messageId]);
  if (!out || out.direction !== 'out') return null;
  const inbound = out.parent_id ? await one(`SELECT id, message FROM ai_messages WHERE id = $1`, [out.parent_id]) : null;
  const facts = turnFacts(out.meta);
  const before = facts.sessionBefore || {};
  return {
    out, inbound,
    utterance: inbound?.message || null,
    intent: facts.intent || out.intent || null,
    prev_intent: before.current_intent || before.prev_intent || null,
    scope: facts.scope,
    memory: facts.memory,
  };
}

/**
 * Queue a suggestion for a reply. One pending suggestion per reply and kind: a second pick
 * replaces the first. Returns the stored row, or { error } when the reply has no customer message.
 */
export async function suggest({ kind, messageId, intent = null, responseText = null, rejectedTexts = [], note = null, by = null, fromIntent }) {
  if (!KINDS.includes(kind)) return { error: `kind must be one of ${KINDS.join(', ')}` };
  const turn = await turnOf(messageId);
  if (!turn) return { error: 'reply not found' };
  if (!turn.utterance) return { error: 'the customer message for this reply is missing' };
  if (kind === 'intent_example' && !intent) return { error: 'intent is required' };
  if (kind !== 'intent_example' && !String(responseText || '').trim()) return { error: 'response_text is required' };
  const t = nowMs();
  const row = await one(
    `INSERT INTO ai_intent_proposals
       (id, pick, message_id, session_id, utterance, intent_name, from_intent, prev_intent, scope, dialect,
        response_text, original_reply, rejected_texts, memory_used, note, created_by, created_at, updated_at,
        source, origin, kind)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,$15,$16,$17,$17,'suggestion','person',$18)
     ON CONFLICT (tenant_id, message_id, pick) WHERE status = 'pending' AND message_id IS NOT NULL AND pick IS NOT NULL
     DO UPDATE SET intent_name = EXCLUDED.intent_name, response_text = EXCLUDED.response_text, rejected_texts = EXCLUDED.rejected_texts,
                   note = EXCLUDED.note, created_by = EXCLUDED.created_by, updated_at = EXCLUDED.updated_at
     RETURNING ${COLUMNS}`,
    [newId('sug'), kind, turn.out.id, turn.out.session_id, turn.utterance,
      intent || turn.intent, fromIntent === undefined ? turn.intent : fromIntent, turn.prev_intent, turn.scope,
      sessionDialect(turn.utterance, null), responseText ? String(responseText).trim() : null, turn.out.message,
      JSON.stringify((rejectedTexts || []).filter(Boolean).slice(0, 6)), JSON.stringify(turn.memory || null), note, by, t, proposalKind(kind)]);
  return shape(row);
}

export async function listSuggestions({ status = 'pending', kind = null, limit = 200 } = {}) {
  const rows = await q(
    `SELECT ${COLUMNS} FROM ai_intent_proposals
      WHERE ${PICKS} AND ($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR pick = $2)
      ORDER BY created_at DESC LIMIT $3`,
    [status === 'all' ? null : status, kind, Math.min(Math.max(Number(limit) || 200, 1), 500)]);
  return rows.map(shape);
}

export async function getSuggestion(id) {
  return shape(await one(`SELECT ${COLUMNS} FROM ai_intent_proposals WHERE id = $1 AND ${PICKS}`, [id]));
}

/** Pending suggestions for these replies, keyed by message id (the Playground marks picked turns). */
export async function suggestionsForMessages(ids) {
  const list = (ids || []).filter(Boolean);
  if (!list.length) return {};
  const rows = await q(
    `SELECT id, pick AS kind, status, message_id, intent_name AS intent, response_text FROM ai_intent_proposals
      WHERE ${PICKS} AND message_id = ANY($1::text[]) AND status <> 'rejected' ORDER BY created_at`, [list]);
  const out = {};
  for (const r of rows) (out[r.message_id] ||= []).push(r);
  return out;
}

/** Move quality by `delta` on rows, clamped to [0.2, 1]. Returns [{id, quality_before, quality_after}]. */
export async function nudgeQuality(ids, delta) {
  const list = [...new Set((ids || []).filter(Boolean))];
  if (!list.length || !delta) return [];
  const rows = await q(
    `WITH old AS (SELECT id, quality FROM ai_training WHERE id = ANY($1::text[]) AND deleted_at IS NULL FOR UPDATE)
     UPDATE ai_training t SET quality = LEAST(1, GREATEST($3, COALESCE(t.quality, 1) + $2)), updated_at = $4
       FROM old WHERE t.id = old.id
     RETURNING t.id, old.quality AS quality_before, t.quality AS quality_after`,
    [list, delta, QUALITY_MIN, nowMs()]);
  return rows.map((r) => ({ id: r.id, quality_before: Number(r.quality_before ?? 1), quality_after: Number(r.quality_after) }));
}

async function rateOriginal(s, rating, by) {
  const t = nowMs();
  await q(
    `INSERT INTO ai_message_feedback (id, message_id, session_id, feedback, note, created_by, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$7)
     ON CONFLICT (tenant_id, message_id) DO UPDATE SET feedback = EXCLUDED.feedback, updated_at = EXCLUDED.updated_at`,
    [newId('fbk'), s.message_id, s.session_id, rating, `suggestion ${s.id}`, by, t]);
  await annotateTurn(s.message_id, { rating: { value: rating, at: t } }).catch(() => {});
}

const LANG = { tagalog: 'tagalog', english: 'english', taglish: 'taglish' };

/**
 * Apply a pending suggestion. `edits` may override intent and response_text (the reviewer can
 * fix a pick before approving). Returns { suggestion, learned } or { error, status }.
 */
export async function approveSuggestion(id, { by = null, note = null, edits = {} } = {}) {
  const s = await getSuggestion(id);
  if (!s) return { error: 'suggestion not found', status: 404 };
  if (s.status !== 'pending') return { error: `already ${s.status}`, status: 409 };
  const intent = edits.intent || s.intent;
  const reply = String(edits.response_text ?? s.response_text ?? '').trim();
  const language = LANG[s.dialect] || 'taglish';
  const mem = s.memory_used || {};
  const created = [];
  let nudged = [];
  let rated = null;
  let feedback = [];

  const before = s.message_id ? await learnedSnapshot(s.message_id).catch(() => null) : null;

  if (s.kind === 'intent_example') {
    const ph = await createMemory('phrasing', { intent, text: s.utterance.slice(0, 400), language, prev_intent: s.prev_intent || null }, { by });
    created.push({ id: ph.id, store: 'phrasing', label: `“${s.utterance}” → ${intent}` });
    if (reply) {
      const ex = await createMemory('example', { intent, stage: 'respond', language, customer: s.utterance.slice(0, 600), reply: reply.slice(0, 1200), tone: [], quality: 1 }, { by });
      created.push({ id: ex.id, store: 'example', label: `“${s.utterance}” → ${reply.slice(0, 60)}` });
    }
    // The phrasings that steered the turn to the wrong intent count for a little less.
    if (s.from_intent && s.from_intent !== intent) {
      const misrouted = await q(`SELECT id FROM ai_training WHERE id = ANY($1::text[]) AND COALESCE(current_intent, intent) = $2`,
        [mem.phrasings || [], s.from_intent]);
      nudged = await nudgeQuality(misrouted.map((r) => r.id), -QUALITY_STEP);
    }
  } else {
    if (!reply) return { error: 'response_text is required', status: 400 };
    const ex = await createMemory('example', { intent, stage: 'respond', language, customer: s.utterance.slice(0, 600), reply: reply.slice(0, 1200), tone: [], quality: 1 }, { by });
    created.push({ id: ex.id, store: 'example', label: `“${s.utterance}” → ${reply.slice(0, 60)}` });
    const keptOriginal = s.kind === 'preferred_reply' && reply === String(s.original_reply || '').trim();
    if (s.message_id) {
      rated = keptOriginal ? 'up' : 'down';
      await rateOriginal(s, rated, by);
    }
    if (s.kind === 'reply_correction') nudged = await nudgeQuality(mem.facts || [], -QUALITY_STEP);
    else if (keptOriginal) {
      // Only the phrasings of this intent helped the turn; other retrieved phrasings did not.
      const own = await q(`SELECT id FROM ai_training WHERE id = ANY($1::text[]) AND COALESCE(current_intent, intent) = $2`, [mem.phrasings || [], intent]);
      nudged = await nudgeQuality([...(mem.facts || []), ...own.map((r) => r.id)], QUALITY_STEP);
    }
  }

  if (before && s.message_id) {
    const after = await learnedSnapshot(s.message_id).catch(() => null);
    if (after) feedback = learnedDiff(before, after);
  }
  nudged = nudged.filter((n) => n.quality_before !== n.quality_after); // already at the limit
  if (nudged.length) {
    const labels = new Map((s.message_id ? await memoryOfMessage(s.message_id).catch(() => []) : []).map((i) => [i.id, i]));
    nudged = nudged.map((n) => ({ ...n, store: labels.get(n.id)?.store || null, label: labels.get(n.id)?.label || n.id }));
  }
  const learned = { created, quality: nudged, rated_original: rated, weights: feedback };

  const t = nowMs();
  const row = await one(
    `UPDATE ai_intent_proposals SET status = 'approved', intent_name = $2, response_text = $3, reviewer = $4, review_note = $5,
            result = $6::jsonb, updated_at = $7 WHERE id = $1 RETURNING ${COLUMNS}`,
    [s.id, intent, reply || null, by, note, JSON.stringify(learned), t]);
  await invalidateTenant(currentTenant()).catch(() => {});
  return { suggestion: shape(row), learned };
}

export async function rejectSuggestion(id, { by = null, note = null } = {}) {
  const row = await one(
    `UPDATE ai_intent_proposals SET status = 'rejected', reviewer = $2, review_note = $3, updated_at = $4
      WHERE id = $1 AND ${PICKS} AND status = 'pending' RETURNING ${COLUMNS}`, [id, by, note, nowMs()]);
  return shape(row);
}
