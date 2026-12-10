// Order references: "RF-20261205-0003", "ORD-123" (a prefix glued to a number, never "order RF-…").
const ORDER_ID = /\b(?:ORD|ORDER|RF|LD)[-_]?\d[A-Z0-9-]{2,}\b/gi;
const PHONE = /\+?\d[\d\s-]{7,}\d/g;
const NUMBER = /\b\d{2,}\b/g;
// A peso amount glued to its sign ("P50", "PHP120", "Php 1,200.00"): \b misses the number in "P50".
const PESO = /(?<![A-Za-z])(?:PHP|Php|php|P)\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2})?(?![\d])/g;
// A bare digit is only a claim next to a count word: "1 galon", "3 bottles", "2 orders".
const UNIT_COUNT = /\b(\d)\s*(?:galon|galong|gallons?|bottles?|botelya|containers?|jugs?|orders?|deliver(?:y|ies)|pcs|piraso)\b/gi;

// Ids and timestamps in tool JSON are full of digits ("…-41131624-…", "2026-11-28T15:52:46Z");
// a number in the reply must not count as verified just because those digits contain it.
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ISO_TIME = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g;
const PREFIXED_ID = /\b[a-z]{2,8}_[a-z0-9]{6,}(?:_[a-z0-9]+)*\b/gi;

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function isGrounded(claim, haystack, digitsOnly) {
  const digits = claim.replace(/\D/g, '');
  if (/^\+?\d[\d\s-]*\d$/.test(claim) && digits.length >= 7) {
    // A phone number: compare its last 10 digits, whatever the spacing or prefix (0917…, +63917…).
    return digitsOnly.includes(digits.slice(-10));
  }
  // A number or reference must appear as a whole token, not inside a longer number.
  return new RegExp(`(^|[^0-9A-Za-z])${escape(claim)}(?![0-9A-Za-z])`, 'i').test(haystack);
}

// "1,200.00" and "1200" are the same amount: drop thousands separators and a zero decimal part.
const plainNumbers = (text) => String(text ?? '').replace(/(\d),(?=\d{3}(?!\d))/g, '$1').replace(/(\d)\.00(?!\d)/g, '$1');

export function groundCheck(reply, { slots, contextBlock }) {
  const raw = plainNumbers([JSON.stringify(slots ?? {}), contextBlock ?? ''].join('\n'));
  const haystack = raw.replace(UUID, ' ').replace(ISO_TIME, ' ').replace(PREFIXED_ID, ' ');
  const digitsOnly = haystack.replace(/\D/g, '');

  reply = plainNumbers(reply);
  const claims = new Set();
  for (const re of [ORDER_ID, PHONE, NUMBER]) {
    for (const m of String(reply).matchAll(re)) claims.add(m[0].trim());
  }
  for (const m of String(reply).matchAll(UNIT_COUNT)) claims.add(m[1]);
  for (const m of String(reply).matchAll(PESO)) claims.add(m[1].replace(/,/g, ''));

  const unverified = [];
  for (const c of claims) {
    if (!isGrounded(c, haystack, digitsOnly)) unverified.push(c);
  }
  return { ok: unverified.length === 0, unverified };
}
