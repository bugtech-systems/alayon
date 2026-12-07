// src/learning/proposals.js
// Observe → Propose. A turn the agent could not place (low confidence, no
// grounding) becomes a proposal instead of only a handoff. Proposals are
// drafts: nothing here changes what the live agent does until a person
// approves one (see activate.js).
import crypto from 'node:crypto';
import { q, one, newId, nowMs } from '../db.js';

const hashContact = (c) => (c ? crypto.createHash('sha256').update(String(c)).digest('hex').slice(0, 16) : null);

export function suggestName(text) {
  const words = String(text || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)).slice(0, 3);
  return words.length ? words.join('_') : null;
}
const STOP = new Set(['po', 'ang', 'mga', 'ako', 'ko', 'naman', 'lang', 'yung', 'the', 'and', 'can', 'you', 'please', 'pls', 'ba', 'sa', 'ng', 'na', 'pa', 'nyo', 'niyo', 'kayo', 'ninyo', 'paano', 'how', 'what']);

/**
 * @param {object} p
 * @param {string} p.utterance
 * @param {string} [p.sessionId]
 * @param {string} [p.messageId]
 * @param {string} [p.contactNumber]   hashed before storing
 * @param {number} [p.confidence]
 * @param {Array<{intent:string, score?:number}>} [p.candidates]
 * @param {'low_confidence'|'free_mode'|'operator'|'chat_rating'} [p.source]
 * @param {object} [p.suggested]       free-mode draft (description, examples, slots, tools, next_intents)
 * @param {string} [p.suggestedName]
 */
export async function recordProposal(p) {
  const utterance = String(p.utterance || '').trim();
  if (!utterance) return null;
  const id = newId('prp');
  const t = nowMs();
  await q(
    `INSERT INTO ai_intent_proposals
       (id, source, utterance, session_id, message_id, contact_hash, confidence, top_candidates,
        suggested_name, suggested, provenance, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$12)`,
    [id, p.source || 'low_confidence', utterance.slice(0, 1000), p.sessionId || null, p.messageId || null,
      hashContact(p.contactNumber), p.confidence ?? null, JSON.stringify(p.candidates || []),
      p.suggestedName || suggestName(utterance), p.suggested ? JSON.stringify(p.suggested) : null,
      JSON.stringify({ session_id: p.sessionId || null, message_id: p.messageId || null, at: t }), t],
  );
  return id;
}

export async function listProposals({ status = null, limit = 100 } = {}) {
  return q(
    `SELECT * FROM ai_intent_proposals
      WHERE ($1::text IS NULL OR status = $1 OR ($1 = 'open' AND status IN ('pending','ready','eval_failed')))
      ORDER BY (status = 'ready') DESC, cluster_size DESC, created_at DESC
      LIMIT $2`, [status, Math.min(Number(limit) || 100, 500)]);
}

export async function getProposal(id) {
  return one(`SELECT * FROM ai_intent_proposals WHERE id = $1`, [id]);
}

export async function rejectProposal(id, { reviewer, note }) {
  const row = await one(
    `UPDATE ai_intent_proposals SET status = 'rejected', reviewer = $2, review_note = $3, updated_at = $4
      WHERE id = $1 AND status IN ('pending','ready','eval_failed') RETURNING *`,
    [id, reviewer, note || null, nowMs()]);
  if (row?.cluster_id) {
    await q(`UPDATE ai_intent_proposals SET status = 'rejected', reviewer = $2, updated_at = $3
              WHERE cluster_id = $1 AND status IN ('pending','ready')`, [row.cluster_id, reviewer, nowMs()]);
  }
  return row;
}
