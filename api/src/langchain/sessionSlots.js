// src/workflow/sessionSlots.js
'use strict';

import { sanitizePhoneNumber } from "../utils/helpers.js";

/* ────────────────────────────────────────────────────────── */
/*  Session slot hydration                                     */
/* ────────────────────────────────────────────────────────── */

/**
 * Promote identity/contact fields into session.slots so downstream
 * consumers (classifier prompt, tools, composer) see the phone
 * immediately instead of re-deriving it every turn.
 *
 * Rules:
 *  - contact_number wins over phone if both are missing.
 *  - Existing slot values are NEVER overwritten (user may have corrected).
 *  - Returns a NEW object; caller decides whether to persist.
 */
export function hydrateContactSlots(slots, session, contactNumber, customer) {
  const out = { ...(slots || {}) };

  const phone =
    contactNumber ||
    session?.contact_number ||
    session?.slots?.contact_number ||
    session?.slots?.phone ||
    customer?.phone ||
    null;

  if (phone && !hasValue(out.phone)) out.phone = String(sanitizePhoneNumber(phone));
  // Intents ask for `contact_number` (regex ^(\+?63|0)9…): the number the customer
  // is texting from is that number, so never ask them for it.
  if (phone && !hasValue(out.contact_number)) {
    const local = String(sanitizePhoneNumber(phone) || '');
    if (/^9\d{9}$/.test(local)) out.contact_number = `0${local}`;
  }
  // if (phone && !hasValue(out.phone))          out.phone          = String(phone);

  if (customer?.id && !hasValue(out.customer_id)) {
    out.customer_id = String(customer.id);
  }
  if (customer?.id && hasValue(customer.first_name) && !hasValue(out.first_name)) {
    out.first_name = String(customer.first_name);
  }
    if (customer?.id && hasValue(customer.last_name) && !hasValue(out.last_name)) {
    out.last_name = String(customer.last_name);
  }
    if (customer?.id && !hasValue(out.is_subscribed)) {
    out.is_subscribed = String(customer.is_subscribed);
  }
  return {...out, ...customer};
}

export function hasValue(v) {
  return v !== null && v !== undefined &&
    (typeof v !== 'string' || v.trim().length > 0);
}
/* ────────────────────────────────────────────────────────── */
/*  Explicit order facts in the message                        */
/* ────────────────────────────────────────────────────────── */

const COUNT_UNIT = /\b(\d{1,3})\s*(?:x\s*)?(?:ka\s+)?(?:(slim|round)\s+)?(galon|galong|gallons?|gals?|bottles?|botelya|containers?|jugs?|pcs|piraso|slim|round)\b(?:\s+(?:na\s+)?(slim|round))?/gi;

/**
 * Quantity/size the customer states outright ("3 galon na slim", "2 ka galon", "4 round").
 * A small classifier keeps an old slot (quantity=2 from the last order) instead of the number
 * in front of it, so the agent reads these deterministically and they win over stored slots.
 * "5 gallon slim" / "5-gal round" name the container size, not a count, and are skipped.
 */
export function explicitOrderSlots(text) {
  const out = {};
  const s = String(text || '');
  for (const m of s.matchAll(COUNT_UNIT)) {
    const n = Number(m[1]);
    const unit = m[3].toLowerCase();
    const sizeAfter = m[4] || (/^(slim|round)$/.test(unit) ? unit : null);
    if (n === 5 && /^(gallons?|gals?|galon)$/.test(unit) && (m[4] || /^\s*(?:-|slim|round)/i.test(s.slice(m.index + m[0].length)))) continue;
    if (n >= 1 && n <= 200 && out.quantity === undefined) out.quantity = n;
    const size = m[2] || sizeAfter;
    if (size && out.size === undefined) out.size = size.toLowerCase();
  }
  const when = s.match(/\b(sa makalawa|day after tomorrow|tomorrow|bukas|buwas|today|ngayon|20\d{2}-\d{2}-\d{2})\b/i);
  if (when) out.schedule = when[1].toLowerCase();
  if (out.size === undefined) {
    const sizes = [...new Set([...s.matchAll(/\b(slim|round)\b/gi)].map((m) => m[1].toLowerCase()))];
    if (sizes.length === 1) out.size = sizes[0];
  }
  return out;
}

/**
 * The declared slots of `intentRow` that this turn gave a value to (new or changed), for
 * telling a slot answer ("quantity: 2") from a new request. Contact details are left out:
 * they come from the session, not from the customer's answer.
 */
export function slotsAnswered(before = {}, after = {}, intentRow = null) {
  let schema = intentRow?.slot_schema;
  if (typeof schema === 'string') { try { schema = JSON.parse(schema); } catch { schema = []; } }
  const declared = (Array.isArray(schema) ? schema : [])
    .map((s) => (typeof s === 'string' ? s : s?.name)).filter((n) => n && n !== 'contact_number');
  return declared.filter((k) => hasValue(after?.[k]) && String(after[k]) !== String(before?.[k] ?? ''));
}

/** Who the customer is and where they are: kept when an order is declined, for the next one. */
const CUSTOMER_SLOTS = new Set(['contact_number', 'phone', 'address', 'name', 'first_name', 'last_name', 'customer_name', 'customer_id']);

/**
 * The slots to drop when the customer says no at a confirmation: the declined intent's own
 * details (item, quantity, schedule…) and the arguments of the action it held, so the next
 * order starts empty instead of re-quoting the one just declined. Customer details stay.
 */
export function declinedSlots(intentRow = null, pendingArgs = {}) {
  let schema = intentRow?.slot_schema;
  if (typeof schema === 'string') { try { schema = JSON.parse(schema); } catch { schema = []; } }
  const declared = (Array.isArray(schema) ? schema : []).map((s) => (typeof s === 'string' ? s : s?.name));
  return [...new Set([...declared, ...Object.keys(pendingArgs || {})])].filter((k) => k && !CUSTOMER_SLOTS.has(k));
}

/* ────────────────────────────────────────────────────────── */
/*  Answers to the slot the agent asked for                    */
/* ────────────────────────────────────────────────────────── */

const FILLER = /\b(po|lang|naman|na|yung|ang|ng|sa|please|pls|mga|ko|ako|siguro|ata)\b/gi;
const WHEN = /\b(sa makalawa|day after tomorrow|tomorrow|bukas|buwas|today|ngayon|mamaya|later|20\d{2}-\d{2}-\d{2})\b/i;
const NUMBER_WORDS = { isa: 1, isang: 1, one: 1, dalawa: 2, dalawang: 2, two: 2, tatlo: 3, tatlong: 3, three: 3, apat: 4, four: 4, lima: 5, limang: 5, five: 5, anim: 6, six: 6, pito: 7, seven: 7, walo: 8, eight: 8, siyam: 9, nine: 9, sampu: 10, ten: 10 };

/**
 * Values for the slots the agent just asked for, read from the customer's reply by each
 * slot's type, for when the classifier left them empty ("3 po", "yung slim", "bukas").
 * Numbers take the first number (or number word); enums take the one option named; dates take
 * today/tomorrow words; a yes/no takes oo/hindi. Free text is used only when exactly one slot
 * was asked and the reply is a short answer, not a question. Returns { name: value }.
 */
export function awaitedSlotAnswers(text, defs = []) {
  const out = {};
  const s = String(text || '').trim();
  if (!s || defs.length === 0) return out;
  const lower = s.toLowerCase();
  for (const def of defs) {
    const name = def?.name;
    if (!name) continue;
    const type = String(def.type || 'string').toLowerCase();
    const options = def.values || def.options || def.enum;
    if (Array.isArray(options) && options.length) {
      const named = options.filter((o) => new RegExp(`\\b${String(o).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(lower));
      if (named.length === 1) out[name] = String(named[0]);
    } else if (type === 'integer' || type === 'number') {
      const digits = lower.match(/\b\d+(?:\.\d+)?\b/);
      const word = lower.split(/\s+/).find((w) => NUMBER_WORDS[w]);
      const n = digits ? Number(digits[0]) : word ? NUMBER_WORDS[word] : null;
      if (n != null && (type === 'number' || Number.isInteger(n))) out[name] = n;
    } else if (type === 'boolean') {
      if (/^(oo|opo|yes|yup|sige|meron|mayroon)\b/.test(lower)) out[name] = true;
      else if (/^(hindi|no|wala|nope|ayaw)\b/.test(lower)) out[name] = false;
    } else if (type === 'date' || /date|schedule|when|kailan|araw|day/.test(name)) {
      const m = lower.match(WHEN);
      if (m) out[name] = m[1];
    }
  }
  if (defs.length === 1 && out[defs[0].name] === undefined && String(defs[0].type || 'string').toLowerCase() === 'string') {
    const answer = s.replace(FILLER, ' ').replace(/\s+/g, ' ').replace(/^[\s,.-]+|[\s,.!-]+$/g, '').trim();
    const looksLikeQuestion = /\?|^(ano|magkano|paano|bakit|saan|kailan|pwede|can|what|how|why|where|when)\b/i.test(s);
    if (answer && answer.length <= 80 && answer.split(' ').length <= 10 && !looksLikeQuestion) out[defs[0].name] = answer;
  }
  return out;
}
