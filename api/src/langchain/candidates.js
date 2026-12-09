// src/langchain/candidates.js
// The intents the agent nearly picked on a turn, so a trainer can see the
// alternatives and choose another one. There is no classifier top-k: this
// merges the signals the turn already has, one score per intent (0..1):
//   classifier  the picked intent and its confidence
//   retrieval   the best promoted / example / knowledge hit for that intent
//   transition  next_intent_candidates scored from the conversation so far
// Only intents in `allowed` (the turn's allow-list or the active catalog) are kept.

const SOURCES = ['classifier', 'retrieval', 'transition'];

const clamp01 = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : null;
};

const hitScore = (h) => clamp01(h?.composite_score ?? h?.score ?? h?.similarity);

/**
 * @param {object} p
 * @param {{intent?: string, confidence?: number}} [p.classification]
 * @param {{promoted?: object[], examples?: object[], knowledge?: object[], nextIntentCandidates?: object[]}} [p.retrieval]
 * @param {string[]|Set<string>} [p.allowed]  intent names that may be offered
 * @param {number} [p.limit]
 * @returns {{intent: string, score: number, sources: string[], picked: boolean}[]}
 */
export function buildCandidates({ classification = {}, retrieval = {}, allowed = null, limit = 5 } = {}) {
  const ok = allowed ? new Set(allowed) : null;
  const byIntent = new Map();
  const add = (intent, score, source) => {
    if (!intent || score == null || (ok && !ok.has(intent))) return;
    const cur = byIntent.get(intent) || { intent, score: 0, sources: new Set() };
    cur.score = Math.max(cur.score, score);
    cur.sources.add(source);
    byIntent.set(intent, cur);
  };

  for (const h of [...(retrieval.promoted || []), ...(retrieval.examples || []), ...(retrieval.knowledge || [])]) {
    add(h?.intent, hitScore(h), 'retrieval');
  }
  for (const c of retrieval.nextIntentCandidates || []) add(c?.intent, clamp01(c?.score), 'transition');
  // The classifier's pick always appears, even when retrieval found nothing for it.
  const picked = classification.intent || null;
  if (picked && (!ok || ok.has(picked))) add(picked, clamp01(classification.confidence) ?? 0, 'classifier');

  return [...byIntent.values()]
    .map((c) => ({
      intent: c.intent,
      score: Math.round(c.score * 1000) / 1000,
      sources: SOURCES.filter((s) => c.sources.has(s)),
      picked: c.intent === picked,
    }))
    .sort((a, b) => b.score - a.score || Number(b.picked) - Number(a.picked))
    .slice(0, limit);
}
