// Rough token estimate (~4 chars/token). Good enough for analytics.
/**
 * Cheap approximation. ~4 characters per token for English text.
 * Only used for analytics — never for billing or hard limits.
 */
export function approxTokens(text) {
  if (!text) return 0;
  return Math.ceil(String(text).length / 4);
}