// src/workflow/guardrails.js
'use strict';

/** Advisory injection detector — does NOT block, just flags for the trace. */
export function detectInjection(text) {
  const s = String(text || '').toLowerCase();
  const patterns = [
    /ignore (all )?(previous|above|prior) (instructions|prompts?)/,
    /disregard .* (instructions|prompts?)/,
    /reveal (your )?(system )?(prompt|instructions)/,
    /you are now/,
    /act as .* (admin|system|developer)/,
    /<\/?system>/,
  ];
  return patterns.some((p) => p.test(s));
}

/** Advisory off-scope detector — flags non-Alayon intents for composer deflection. */
export function detectOffScope(text) {
  const s = String(text || '').toLowerCase();
  const patterns = [
    /\b(write|create|generate) (code|script|program|malware)\b/,
    /\b(legal advice|lawsuit|sue|attorney|contract)\b/,
    /\b(diagnos|prescription|medical advice|symptom)\b/,
    /\b(stock|crypto|forex|betting|casino)\b/,
  ];
  return patterns.some((p) => p.test(s));
}