// Repeated replies. The agent must not send the same reply again: exact copies, and near
// copies that only change a word or two ("Ilang galon po?" → "Ilang galon po ang kailangan?").
const norm = (s) => String(s || '').trim().toLowerCase();
const words = (s) => norm(s).normalize('NFKD').replace(/[^a-z0-9ñ\s]/g, ' ').split(/\s+/).filter(Boolean);

/** Word overlap of two replies, 0..1 (Jaccard on their words). */
export function replySimilarity(a, b) {
  const A = new Set(words(a)); const B = new Set(words(b));
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n += 1;
  return n / (A.size + B.size - n);
}

/** Share of the earlier reply's words that the new one says again (0..1). */
export function restated(prev, reply) {
  const A = new Set(words(prev)); const B = new Set(words(reply));
  if (A.size < 8) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n += 1;
  return n / A.size;
}

/**
 * True when `reply` is the same as, nearly the same as, or mostly a restatement of one of the
 * last three replies (the same list again with a sentence added).
 */
export function isRepeat(reply, recent = [], threshold = 0.8) {
  if (!reply || !Array.isArray(recent)) return false;
  return recent.slice(-3).some((prev) => prev && (norm(prev) === norm(reply)
    || replySimilarity(prev, reply) >= threshold || restated(prev, reply) >= 0.85));
}

/** Exact copy of one of the last three replies (kept for the loop record). */
export function isDuplicate(recent, reply) {
  if (!reply || !Array.isArray(recent)) return false;
  const r = norm(reply);
  return recent.slice(-3).some((prev) => norm(prev) === r);
}
