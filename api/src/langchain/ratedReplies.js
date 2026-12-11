// Replies staff rated for an intent, for the composer: what to write like and what to avoid.
//   good: replies rated good, staff corrections (the corrected text), and replies a trainer
//         picked over the alternatives (approved preferred_reply suggestions)
//   bad:  replies rated bad, the original of a correction, and the alternatives a trainer
//         passed over
// The closest to the customer's message come first, then the newest. Retrieval weights
// (retrieve.js memoryFeedbackWeights) already move the examples a rated reply used; this puts
// the rated replies themselves in front of the model, so a bad reply is not written again.
import { q } from '../db.js';

const DAYS = 120;
const oneLine = (v, max = 360) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const words = (s) => new Set(String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9ñ\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2));

/** Shared words over the larger word set (0..1): a one-word message is not a close match to a full question. */
export function overlap(a, b) {
  const A = words(a); const B = words(b);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n += 1;
  return n / Math.max(A.size, B.size);
}

/** Pure: feedback rows and suggestion rows → { good, bad }, closest to `userText` first. */
export function pickRated({ feedback = [], suggestions = [], userText = '', limit = 3 }) {
  const good = []; const bad = [];
  for (const r of feedback) {
    const customer = oneLine(r.customer, 200);
    if (r.feedback === 'up' && r.reply) good.push({ customer, reply: oneLine(r.reply), at: Number(r.at) || 0, source: 'rated good' });
    if (r.feedback === 'down' && r.reply) bad.push({ customer, reply: oneLine(r.reply), note: oneLine(r.note, 160) || null, at: Number(r.at) || 0, source: 'rated bad' });
    if (r.feedback === 'correction') {
      if (r.corrected_reply) good.push({ customer, reply: oneLine(r.corrected_reply), at: Number(r.at) || 0, source: 'staff correction' });
      if (r.reply) bad.push({ customer, reply: oneLine(r.reply), note: oneLine(r.note, 160) || 'staff corrected this reply', at: Number(r.at) || 0, source: 'corrected' });
    }
  }
  for (const s of suggestions) {
    const customer = oneLine(s.utterance, 200);
    if (s.response_text) good.push({ customer, reply: oneLine(s.response_text), at: Number(s.at) || 0, source: 'picked by a trainer' });
    for (const text of Array.isArray(s.rejected_texts) ? s.rejected_texts : []) {
      if (text) bad.push({ customer, reply: oneLine(text), note: 'a trainer picked another reply over this one', at: Number(s.at) || 0, source: 'passed over' });
    }
  }
  const rank = (list) => {
    const seen = new Set();
    return list
      .map((x) => ({ ...x, score: overlap(userText, x.customer) }))
      .sort((a, b) => b.score - a.score || b.at - a.at)
      .filter((x) => { const k = x.reply.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })
      .slice(0, limit)
      .map(({ score, at, ...x }) => x);
  };
  const goodList = rank(good);
  // A reply that is both (rated good once, bad later) is not shown as either.
  const goodText = new Set(goodList.map((g) => g.reply.toLowerCase()));
  return { good: goodList, bad: rank(bad.filter((b) => !goodText.has(b.reply.toLowerCase()))) };
}

/** Rated replies for `intent` in the open store. Never throws: no ratings is { good: [], bad: [] }. */
export async function ratedReplies({ intent, userText = '', limit = 3 }) {
  if (!intent) return { good: [], bad: [] };
  const since = Date.now() - DAYS * 86_400_000;
  const [feedback, suggestions] = await Promise.all([
    q(`SELECT f.feedback, f.corrected_reply, f.note, m.message AS reply, i.message AS customer, f.updated_at AS at
         FROM ai_message_feedback f
         JOIN ai_messages m ON m.id = f.message_id AND m.tenant_id = f.tenant_id
         LEFT JOIN ai_messages i ON i.id = m.parent_id AND i.tenant_id = m.tenant_id
        WHERE COALESCE(f.corrected_intent, m.intent) = $1 AND m.deleted_at IS NULL AND f.updated_at >= $2
        ORDER BY f.updated_at DESC LIMIT 60`, [intent, since]).catch(() => []),
    q(`SELECT utterance, response_text, rejected_texts, updated_at AS at FROM ai_intent_proposals
        WHERE origin = 'person' AND pick = 'preferred_reply' AND status = 'approved' AND intent_name = $1 AND updated_at >= $2
        ORDER BY updated_at DESC LIMIT 30`, [intent, since]).catch(() => []),
  ]);
  return pickRated({ feedback, suggestions, userText, limit });
}
