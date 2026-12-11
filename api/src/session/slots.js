// src/session/slots.js
// The slot ledger: everything the agent knows about this conversation's request, as one
// object with a small interface. Each slot keeps its value and where it came from; tool results
// are kept with their age so a fresh one is reused instead of calling the POS again.
//
//   const ledger = openLedger(stored, { session, contactNumber, customer });
//   ledger.set('quantity', 3, 'customer');          // the customer's words always count
//   ledger.applyToolResult({ tool, args, result, saves });
//   ledger.freshResult(tool, args, maxAgeMs);
//   ledger.bindArgs({ quantity: '{{slots.quantity}}', product: '{{tool.order_quote.product_id}}' });
//   ledger.view();      // { name: value }: what prompts, tools and replies read
//   ledger.history();   // what changed this Turn, and why
//   ledger.toState();   // what the session keeps: slots, slot_sources, tool_results
//
// Priority (CONTEXT.md, Slot): what the customer said this conversation beats a tool result,
// which beats the POS customer record, which beats a Store default. A value is replaced only by
// a source of the same or a higher rank; the same rank means the newer value wins.
// One argument syntax: {{slots.x}}, {{tool.<name>.<field>}}, {{customer.x}}. A bare name in an
// Intent's argument map (tool_payload_map) is read as {{slots.<name>}}.
import { sanitizePhoneNumber } from '../utils/helpers.js';

export const SOURCE_RANK = Object.freeze({
  store_default: 1,
  pos_customer: 2,
  contact: 2, // the number the customer is texting from
  tool: 3,
  customer: 4,
  staff: 4, // a person correcting the slot in Studio
});
// Values saved before the ledger kept sources: treated as the customer's, so nothing lower replaces them.
const LEGACY = 'customer';
export const DEFAULT_RESULT_TTL_MS = 5 * 60 * 1000;
const MAX_RESULTS = 20;

/** A slot or argument has a value: not missing, not blank text, not an empty list. */
export function hasValue(v) {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);
const stable = (v) => {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (isObject(v)) return `{${Object.keys(v).sort().filter((k) => hasValue(v[k])).map((k) => `${k}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
};
/** The key a tool result is kept under: the tool and its arguments, order-insensitive. */
export const resultKey = (tool, args = {}) => `${tool}|${stable(args)}`;

/* ── One argument syntax ──────────────────────────────────────────────── */

const WHOLE = /^\{\{\s*((?:slots|tool|customer)\.[a-z0-9_.]+)\s*\}\}$/i;
const PLACEHOLDER = /\{\{\s*((?:slots|tool|customer)\.[a-z0-9_.]+)\s*\}\}/gi;
const BARE_NAME = /^[a-z][a-z0-9_]*$/i;
const HAS_PLACEHOLDER = /\{\{\s*(?:slots|tool|customer)\.[a-z0-9_.]+\s*\}\}/i;

/**
 * The canonical form of one argument reference. Older forms are read as:
 *   "quantity" (in an argument map)  → "{{slots.quantity}}"
 *   "$quantity", "${quantity}"       → "{{slots.quantity}}"
 *   { $slot: "quantity" }            → "{{slots.quantity}}"
 *   "true" / "false" / "null" (in an argument map) → the value itself
 *   "{{quantity}}"                   → "{{slots.quantity}}"
 * Anything else is a literal and is returned as it is.
 */
export function canonicalRef(value, { bareIsSlot = false } = {}) {
  if (isObject(value) && typeof value.$slot === 'string') return `{{slots.${value.$slot}}}`;
  if (isObject(value) && '$literal' in value) return value.$literal;
  if (typeof value !== 'string') return value;
  const s = value.trim();
  if (HAS_PLACEHOLDER.test(s)) return value;
  const dollar = /^\$\{?([a-z][a-z0-9_]*)\}?$/i.exec(s);
  if (dollar) return `{{slots.${dollar[1]}}}`;
  const braces = /^\{\{\s*([a-z][a-z0-9_]*)\s*\}\}$/i.exec(s);
  if (braces) return `{{slots.${braces[1]}}}`;
  if (bareIsSlot && /^(true|false)$/i.test(s)) return s.toLowerCase() === 'true';
  if (bareIsSlot && /^null$/i.test(s)) return null;
  if (bareIsSlot && BARE_NAME.test(s)) return `{{slots.${s}}}`;
  return value;
}

/** The slot a canonical reference names, or null ("{{slots.quantity}}" → "quantity"). */
export function slotOfRef(ref) {
  const m = typeof ref === 'string' ? /^\{\{\s*slots\.([a-z0-9_]+)\s*\}\}$/i.exec(ref.trim()) : null;
  return m ? m[1] : null;
}

/**
 * An Intent's argument map in the one syntax: { arg: "{{slots.x}}" }. A map written the other way
 * round ({ slot: "arg" }, where the key is a declared slot and the value is not) is turned around.
 */
export function canonicalArgMap(map = {}, declaredSlots = []) {
  const declared = new Set(declaredSlots);
  const out = {};
  for (const [left, right] of Object.entries(isObject(map) ? map : {})) {
    const name = typeof right === 'string' ? right.trim() : isObject(right) ? (right.slot || right.name || right.$slot) : null;
    if (isObject(right) && (right.slot || right.name) && !right.$slot) {
      out[right.arg || left] = `{{slots.${right.slot || right.name}}}`;
    } else if (typeof name === 'string' && BARE_NAME.test(name) && !/^(true|false|null)$/i.test(name) && !declared.has(name) && declared.has(left)) {
      out[name] = `{{slots.${left}}}`;
    } else {
      const v = canonicalRef(right, { bareIsSlot: true });
      if (v !== null) out[left] = v;
    }
  }
  return out;
}

/** Read one reference path ("slots.x", "tool.<name>.<field>", "customer.x") from a context. */
export function readPath(path, ctx = {}) {
  const p = String(path || '');
  const dig = (obj, keys) => keys.reduce((o, k) => (o == null ? undefined : o[k]), obj);
  if (p.startsWith('slots.')) return dig(ctx.slots || {}, p.slice(6).split('.'));
  if (p.startsWith('customer.')) return dig(ctx.customer || {}, p.slice(9).split('.'));
  if (p.startsWith('tool.')) {
    const rest = p.slice(5);
    // Tool names hold dots (water.order.create): take the longest name that ran.
    const names = Object.keys(ctx.tools || {}).filter((n) => rest === n || rest.startsWith(`${n}.`)).sort((a, b) => b.length - a.length);
    if (!names.length) return undefined;
    const run = ctx.tools[names[0]];
    const keys = rest.slice(names[0].length + 1).split('.').filter(Boolean);
    if (!keys.length) return run?.ok !== false;
    if (keys[0] === 'ok') return run?.ok !== false;
    const fromData = dig(run?.data ?? run?.result?.data ?? {}, keys);
    return fromData !== undefined ? fromData : dig(run?.result ?? {}, keys);
  }
  return undefined;
}

/** A template against a context: "{{slots.x}}" alone keeps the value's type; text gets strings. */
export function bindTemplate(raw, ctx = {}, { bareIsSlot = false } = {}) {
  const value = canonicalRef(raw, { bareIsSlot });
  if (Array.isArray(value)) return value.map((v) => bindTemplate(v, ctx));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, bindTemplate(v, ctx)]));
  if (typeof value !== 'string') return value;
  const whole = WHOLE.exec(value.trim());
  if (whole) return readPath(whole[1].toLowerCase(), ctx);
  return value.replace(PLACEHOLDER, (_, path) => { const v = readPath(path.toLowerCase(), ctx); return v == null ? '' : String(v); });
}

/** Arguments from an argument map; arguments with no value are left out. */
export function bindArgMap(map = {}, ctx = {}, { bareIsSlot = false } = {}) {
  const out = {};
  for (const [name, raw] of Object.entries(map || {})) {
    const v = bindTemplate(raw, ctx, { bareIsSlot });
    if (hasValue(v)) out[name] = v;
  }
  return out;
}

/* ── The ledger ───────────────────────────────────────────────────────── */

/**
 * Open the ledger for one Turn (or one edit).
 * @param {object} stored     { slots, slot_sources, tool_results } as the session keeps them
 * @param {object} [o]
 * @param {object} [o.session]        fills the texting number when there is no contactNumber
 * @param {string} [o.contactNumber]  the number the customer is texting from
 * @param {object} [o.customer]       the POS customer record
 * @param {object} [o.defaults]       Store defaults { slot: value }
 * @param {() => number} [o.now]
 */
export function openLedger(stored = {}, { session = null, contactNumber = null, customer = null, defaults = null, now = Date.now } = {}) {
  const values = { ...(isObject(stored.slots) ? stored.slots : {}) };
  const sources = {};
  const keptSources = isObject(stored.slot_sources) ? stored.slot_sources : {};
  for (const k of Object.keys(values)) sources[k] = keptSources[k] || { source: LEGACY, at: 0 };
  const results = isObject(stored.tool_results) ? { ...stored.tool_results } : {};
  const log = [];

  const rank = (s) => SOURCE_RANK[s] ?? 0;
  const ledger = {
    get: (name) => values[name],
    has: (name) => hasValue(values[name]),
    sourceOf: (name) => (name in values ? sources[name]?.source || LEGACY : null),

    /** Set one slot from `source`. Returns true when the value was taken. */
    set(name, value, source = 'customer', { reason = null } = {}) {
      if (!name || !(source in SOURCE_RANK)) return false;
      if (!hasValue(value)) return false;
      const had = name in values && hasValue(values[name]);
      if (had && rank(sources[name]?.source || LEGACY) > rank(source)) {
        if (stable(values[name]) === stable(value)) return false;
        log.push({ slot: name, value, source, kept: values[name], kept_source: sources[name]?.source || LEGACY, at: now() });
        return false;
      }
      if (had && stable(values[name]) === stable(value)) {
        if (rank(source) > rank(sources[name]?.source || LEGACY)) sources[name] = { source, at: now() };
        return true;
      }
      log.push({ slot: name, from: had ? values[name] : undefined, to: value, source, ...(reason ? { reason } : {}), at: now() });
      values[name] = value;
      sources[name] = { source, at: now() };
      return true;
    },

    /** Set many slots from one source. Returns the names that were taken. */
    setMany(obj = {}, source = 'customer', opts = {}) {
      return Object.entries(obj || {}).filter(([k, v]) => ledger.set(k, v, source, opts)).map(([k]) => k);
    },

    /** Drop slots (the customer took them back, an order was placed or declined). */
    remove(names = [], { reason = null } = {}) {
      for (const name of names) {
        if (!(name in values)) continue;
        log.push({ slot: name, from: values[name], to: undefined, removed: true, ...(reason ? { reason } : {}), at: now() });
        delete values[name];
        delete sources[name];
      }
    },

    /**
     * Who the customer is, from the texting number and the POS customer record. Never replaces a
     * value the customer gave; only the contact fields are slots (not the record's other columns).
     */
    hydrate({ session: s = session, contactNumber: number = contactNumber, customer: c = customer } = {}) {
      const phone = number || s?.contact_number || values.contact_number || values.phone || c?.phone || null;
      if (phone) {
        let local = null;
        try { local = String(sanitizePhoneNumber(phone) || ''); } catch { local = null; }
        if (local) ledger.set('phone', local, 'contact');
        if (local && /^9\d{9}$/.test(local)) ledger.set('contact_number', `0${local}`, 'contact');
      }
      if (c?.id) {
        ledger.set('customer_id', String(c.id), 'pos_customer');
        for (const k of ['first_name', 'last_name', 'email']) if (hasValue(c[k])) ledger.set(k, String(c[k]), 'pos_customer');
        if (!hasValue(values.is_subscribed) && c.is_subscribed !== undefined) ledger.set('is_subscribed', String(c.is_subscribed), 'pos_customer');
      }
      if (isObject(defaults)) ledger.setMany(defaults, 'store_default');
      return ledger;
    },

    /**
     * Keep a tool's result, and save the outputs it declares as slots.
     * @param {object} p
     * @param {string} p.tool
     * @param {object} [p.args]
     * @param {object} p.result      the tool's result ({ ok, data, slots? })
     * @param {object|string[]} [p.saves]  { slot: 'field.path' } or ['field'] (slot = field)
     * @returns {string[]} the slots it set
     */
    applyToolResult({ tool, args = {}, result, saves = null }) {
      if (!tool || !result) return [];
      const ok = result.ok !== false;
      results[resultKey(tool, args)] = { tool, args, ok, data: result.data ?? null, at: now() };
      const keys = Object.keys(results);
      if (keys.length > MAX_RESULTS) {
        keys.sort((a, b) => (results[a].at || 0) - (results[b].at || 0)).slice(0, keys.length - MAX_RESULTS).forEach((k) => delete results[k]);
      }
      if (!ok) return [];
      const set = [];
      const map = Array.isArray(saves) ? Object.fromEntries(saves.map((f) => [f, f])) : (isObject(saves) ? saves : {});
      const ctx = { tools: { [tool]: { ok, data: result.data, result } } };
      for (const [slot, field] of Object.entries(map)) {
        const v = readPath(`tool.${tool}.${field}`, ctx);
        if (ledger.set(slot, v, 'tool', { reason: tool })) set.push(slot);
      }
      // A tool may name slot values itself (older tools: result.slots).
      if (isObject(result.slots)) set.push(...ledger.setMany(result.slots, 'tool', { reason: tool }));
      return set;
    },

    /** A kept result of `tool` with these arguments, when younger than maxAgeMs; else null. */
    freshResult(tool, args = {}, maxAgeMs = DEFAULT_RESULT_TTL_MS) {
      const r = results[resultKey(tool, args)];
      return r && r.ok && now() - (r.at || 0) <= maxAgeMs ? r : null;
    },

    /** The context a template is bound against: the slots, the customer, the tools that ran. */
    context(extra = {}) {
      const tools = {};
      for (const r of Object.values(results)) if (!tools[r.tool] || (tools[r.tool].at || 0) <= r.at) tools[r.tool] = r;
      return { slots: { ...values }, customer: customer || {}, tools: { ...tools, ...(extra.tools || {}) } };
    },
    bind: (template, extra = {}) => bindTemplate(template, ledger.context(extra)),
    bindArgs: (map, extra = {}, opts = {}) => bindArgMap(map, ledger.context(extra), opts),

    view: () => ({ ...values }),
    sources: () => Object.fromEntries(Object.keys(values).map((k) => [k, sources[k]?.source || LEGACY])),
    history: () => log.slice(),
    toState: () => ({ slots: { ...values }, slot_sources: { ...sources }, tool_results: { ...results } }),
  };
  return ledger;
}

/* ── Storage adapters ─────────────────────────────────────────────────── */
// The ledger lives on the session: slots in ai_sessions.slots, sources and tool results in
// flow_state. A Turn saves it with the rest of the session (persist stage); an edit outside a
// Turn (Studio, Playground) loads and saves it through one of these, under the session lock.

/** What the session row keeps for the ledger. */
export function storedLedger(session = {}) {
  const flow = isObject(session.flow_state) ? session.flow_state : {};
  return { slots: session.slots || {}, slot_sources: flow.slot_sources || {}, tool_results: flow.tool_results || {} };
}

/** Postgres adapter: reads and writes the session row. */
export function pgSlotStore({ q, one }) {
  return {
    async load(sessionId) {
      const row = await one(`SELECT slots, flow_state FROM ai_sessions WHERE id = $1`, [sessionId]);
      return row ? storedLedger(row) : null;
    },
    async save(sessionId, state) {
      await q(
        `UPDATE ai_sessions SET slots = $2::jsonb,
                flow_state = COALESCE(flow_state, '{}'::jsonb) || jsonb_build_object('slot_sources', $3::jsonb, 'tool_results', $4::jsonb),
                updated_at = $5
          WHERE id = $1`,
        [sessionId, JSON.stringify(state.slots), JSON.stringify(state.slot_sources), JSON.stringify(state.tool_results), Date.now()]);
    },
  };
}

/** In-memory adapter, for tests. */
export function memorySlotStore(initial = {}) {
  const rows = new Map(Object.entries(initial));
  return {
    rows,
    async load(sessionId) { return rows.has(sessionId) ? structuredClone(rows.get(sessionId)) : null; },
    async save(sessionId, state) { rows.set(sessionId, structuredClone(state)); },
  };
}

/**
 * Change a session's slots outside a Turn (a person in Studio): load, apply `fn(ledger)`, save.
 * The caller holds the session lock (runtime/locks.js withSessionLock).
 */
export async function editSlots(store, sessionId, fn, opts = {}) {
  const stored = await store.load(sessionId);
  if (!stored) return null;
  const ledger = openLedger(stored, opts);
  await fn(ledger);
  await store.save(sessionId, ledger.toState());
  return ledger;
}
