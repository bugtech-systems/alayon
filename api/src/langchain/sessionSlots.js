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
