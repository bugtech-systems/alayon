import { hasValue, canonicalArgMap, bindArgMap, slotOfRef } from '../session/slots.js';
'use strict';

/* Shared contract for intent slots and tool payloads. Keeping this outside the
 * LLM prompt makes extraction, persistence, confirmation, and execution agree
 * on the same values. */

export function normalizeSlotSchema(value) {
  if (Array.isArray(value)) return value.filter((slot) => slot && typeof slot === 'object' && slot.name);
  if (typeof value === 'string') {
    try { return normalizeSlotSchema(JSON.parse(value)); } catch { return []; }
  }
  if (value && typeof value === 'object') {
    if (Array.isArray(value.slots)) return normalizeSlotSchema(value.slots);
    return Object.entries(value).map(([name, definition]) => ({
      name,
      ...(definition && typeof definition === 'object' ? definition : { type: definition || 'string' }),
    }));
  }
  return [];
}

export function normalizeObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  }
  return {};
}

export function validateSlotValue(definition, value) {
  if (value === undefined || value === null || value === '') return { ok: false, reason: 'empty' };
  const def = definition || {};
  const type = String(def.type || 'string').toLowerCase();
  if (type === 'integer') {
    const number = Number(value);
    if (!Number.isInteger(number)) return { ok: false, reason: 'not_integer' };
    if (def.min != null && number < Number(def.min)) return { ok: false, reason: 'below_min' };
    if (def.max != null && number > Number(def.max)) return { ok: false, reason: 'above_max' };
    return { ok: true, value: number };
  }
  if (type === 'number') {
    const number = Number(value);
    if (!Number.isFinite(number)) return { ok: false, reason: 'not_number' };
    if (def.min != null && number < Number(def.min)) return { ok: false, reason: 'below_min' };
    if (def.max != null && number > Number(def.max)) return { ok: false, reason: 'above_max' };
    return { ok: true, value: number };
  }
  if (type === 'boolean') {
    if (typeof value === 'boolean') return { ok: true, value };
    const text = String(value).trim().toLowerCase();
    if (['true', 'yes', '1', 'oo', 'opo'].includes(text)) return { ok: true, value: true };
    if (['false', 'no', '0', 'hindi'].includes(text)) return { ok: true, value: false };
    return { ok: false, reason: 'not_boolean' };
  }
  if (type === 'enum' || def.values != null || def.options != null) {
    const rawValues = def.values || def.options || [];
    const values = Array.isArray(rawValues)
      ? rawValues
      : String(rawValues).split(',').map((item) => item.trim()).filter(Boolean);
    const text = String(value).trim();
    if (values.length && !values.map(String).includes(text)) return { ok: false, reason: 'not_allowed_value' };
    return { ok: true, value: text };
  }
  const text = String(value).trim();
  if (def.min_length != null && text.length < Number(def.min_length)) return { ok: false, reason: 'too_short' };
  if (def.max_length != null && text.length > Number(def.max_length)) return { ok: false, reason: 'too_long' };
  if (def.regex) {
    try {
      if (!(new RegExp(def.regex).test(text))) return { ok: false, reason: 'regex_mismatch' };
    } catch { /* Invalid training regex: keep the value instead of crashing chat. */ }
  }
  return { ok: true, value: text };
}

export function sanitizeSlotUpdates(intent, incoming = {}) {
  const schema = normalizeSlotSchema(intent?.slot_schema);
  const byName = new Map(schema.map((slot) => [slot.name, slot]));
  const values = {};
  const rejected = [];
  for (const [name, raw] of Object.entries(normalizeObject(incoming))) {
    const def = byName.get(name);
    if (!def) {
      rejected.push({ name, reason: 'unknown_slot' });
      continue;
    }
    const result = validateSlotValue(def, raw);
    if (result.ok) values[name] = result.value;
    else rejected.push({ name, reason: result.reason });
  }
  return { values, rejected };
}

export function missingRequiredSlots(intent, slots = {}) {
  const have = slots && typeof slots === 'object' ? slots : {};
  return normalizeSlotSchema(intent?.slot_schema)
    .filter((slot) => isRequired(slot) && !hasValue(have[slot.name]))
    .map((slot) => ({
      name: slot.name,
      type: slot.type || 'string',
      label: slot.label || slot.title || slot.name,
      description: slot.description || null,
      prompt: slot.prompt || slot.description || null,
      example: promptSafeExample(slot),
    }));
}

/**
 * A slot's example as a model may see it. A realistic phone number or id in a prompt
 * gets copied into slots as if the customer had said it ("09171234567"), so runs of
 * five or more digits keep their first four and the rest become X ("0917XXXXXXX").
 */
export function promptSafeExample(slot) {
  const ex = slot?.example ?? slot?.format_example ?? null;
  if (ex == null || ex === '') return null;
  return String(ex).replace(/\d{5,}/g, (run) => run.slice(0, 4) + 'X'.repeat(run.length - 4));
}

const digitsOf = (v) => String(v ?? '').replace(/\D/g, '');
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?)?/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * True for a value a model can only copy, never work out: a phone number, an id or
 * reference with five or more digits, an email. Dates ("bukas" → 2026-12-09), counts
 * and enum values are normalised by the model and are not checked here.
 */
function needsGrounding(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  const s = String(value).trim();
  if (!s || ISO_DATE.test(s)) return false;
  if (EMAIL.test(s)) return true;
  return digitsOf(s).length >= 5;
}

/**
 * Keep only slot values (or tool arguments) the turn can back up. A phone number, id or
 * email the model extracted must appear in the customer's message, the session's slots
 * or other known data (`evidence`: customer snapshot, session contact number, tool
 * results); otherwise it was invented, usually copied from a prompt example.
 * Phone numbers compare by their last ten digits, whatever the spacing or prefix.
 * Returns { values, rejected: [{ name, reason: 'not_grounded' }] }.
 */
export function groundSlotUpdates(updates = {}, { userText = '', slots = {}, evidence = [] } = {}) {
  const values = {};
  const rejected = [];
  const sources = [userText, slots, ...(Array.isArray(evidence) ? evidence : [evidence])]
    .filter((s) => s != null && s !== '')
    .map((s) => (typeof s === 'string' ? s : JSON.stringify(s)));
  const known = sources.join('\n');
  const knownLower = known.toLowerCase();
  const knownDigits = sources.map(digitsOf).join('|');
  for (const [name, value] of Object.entries(updates && typeof updates === 'object' ? updates : {})) {
    if (!needsGrounding(value)) { values[name] = value; continue; }
    const s = String(value).trim();
    const d = digitsOf(s);
    const ok = EMAIL.test(s)
      ? knownLower.includes(s.toLowerCase())
      : knownDigits.includes(d.length >= 10 ? d.slice(-10) : d);
    if (ok) values[name] = value;
    else rejected.push({ name, reason: 'not_grounded' });
  }
  return { values, rejected };
}

export function renderSlotDefinition(slot) {
  const allowed = slot.values || slot.options;
  const details = [
    slot.type || 'string',
    isRequired(slot) ? 'required' : 'optional',
    slot.description ? `description=${oneLine(slot.description)}` : null,
    allowed ? `allowed=${Array.isArray(allowed) ? allowed.join('|') : String(allowed)}` : null,
    promptSafeExample(slot) ? `example=${promptSafeExample(slot)}` : null,
  ].filter(Boolean);
  return `${slot.name} [${details.join('; ')}]${slot.prompt ? ` ask="${oneLine(slot.prompt)}"` : ''}`;
}

/**
 * A tool's arguments for an Intent: its argument map bound against the slots in the one syntax
 * (session/slots.js), then the classifier's own arguments where they are grounded in the slots or
 * the message. A bare slot name in an older map reads as {{slots.<name>}}.
 */
export function mapIntentToolArguments(intent, classifierArgs = {}, slots = {}, userText = '') {
  const raw = normalizeObject(intent?.tool_payload_map);
  const declared = normalizeSlotSchema(intent?.slot_schema).map((s) => s.name);
  const mapping = canonicalArgMap(raw, declared);
  const explicit = normalizeObject(classifierArgs);
  const sourceSlots = slots && typeof slots === 'object' ? slots : {};
  const bound = bindArgMap(mapping, { slots: sourceSlots });
  const args = {};

  for (const [arg, ref] of Object.entries(mapping)) {
    if (hasValue(bound[arg])) { args[arg] = bound[arg]; continue; }
    // An older map may name the slot on the left ({ slot: "arg" }) without declaring it.
    const original = raw[arg];
    if (original === undefined) {
      const left = Object.keys(raw).find((k) => raw[k] === arg);
      if (left && hasValue(sourceSlots[left])) { args[arg] = sourceSlots[left]; continue; }
    } else if (typeof original === 'string' && slotOfRef(ref) === original && hasValue(sourceSlots[arg])) {
      args[original] = sourceSlots[arg];
      continue;
    }
    if (hasValue(explicit[arg]) && isGroundedToolArgument(explicit[arg], sourceSlots, userText)) args[arg] = explicit[arg];
  }

  for (const [name, value] of Object.entries(explicit)) {
    if (hasValue(value) && !hasValue(args[name])
      && isGroundedToolArgument(value, sourceSlots, userText)) args[name] = value;
  }
  return args;
}

export function missingToolArguments(intent, tool, args = {}, slots = {}) {
  const missing = [];
  const slotSchema = normalizeSlotSchema(intent?.slot_schema);
  for (const slot of slotSchema) {
    if (isRequired(slot) && !hasValue(slots[slot.name])) {
      missing.push({ name: slot.name, source: 'slot', prompt: slot.prompt || slot.description || null });
    }
  }
  for (const name of tool?.required_args || tool?.requires || []) {
    if (!hasValue(args[name])) missing.push({ name, source: 'tool_arg' });
  }
  return uniqueByName(missing);
}

export function summarizeToolArguments(args = {}) {
  return Object.entries(args)
    .filter(([, value]) => hasValue(value))
    .map(([name, value]) => `${name}=${String(value)}`)
    .join(', ');
}


function isGroundedToolArgument(value, slots, userText) {
  const serialized = safeValue(value);
  const slotValues = Object.values(slots || {}).map(safeValue);
  if (slotValues.includes(serialized)) return true;
  const raw = typeof value === 'string' ? value.trim() : serialized;
  const prompt = String(userText || '').toLocaleLowerCase();
  if (!raw || !prompt) return false;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|\\D)${escaped}(?=$|\\D)`, 'i').test(prompt);
  }
  return prompt.includes(raw.toLocaleLowerCase());
}

function safeValue(value) {
  if (typeof value === 'string') return value.trim();
  try { return JSON.stringify(value); } catch { return String(value); }
}

function isRequired(slot) {
  return slot?.required === true || slot?.required === 1
    || String(slot?.required || '').toLowerCase() === 'true';
}

function uniqueByName(items) {
  const seen = new Set();
  return items.filter((item) => item?.name && !seen.has(item.name) && seen.add(item.name));
}

function oneLine(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 180);
}

