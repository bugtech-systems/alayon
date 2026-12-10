// src/memory/schemas.js
// The four kinds of agent memory, one zod schema each. The memory API, bulk import,
// the proposal drafter and the Studio (studio/src/lib/api/memory.ts mirrors these)
// all validate against the same shapes, so a record means the same thing everywhere.
//
//   Procedure  how an intent is carried out: goal, preconditions, ordered steps.
//   Knowledge  one verified fact. Live numbers (prices, balances, stock) never live
//              here: they change in the POS and a POS tool serves them.
//   Example    a real customer message and the reply to it, for tone, style and
//              templates. Never quoted as a fact.
//   Phrasing   a way a customer says an intent, for the classifier.
import { z } from 'zod';

const INTENT_NAME = /^[a-z][a-z0-9_]{1,63}$/;
const TOOL_NAME = /^[a-z][a-z0-9_.]{1,127}$/;
const SCOPE = /^[a-z0-9_.-]{1,64}$/i;

export const LANGUAGES = ['tagalog', 'english', 'taglish', 'any'];
export const EXAMPLE_STAGES = ['ask', 'confirm', 'respond', 'handoff', 'fallback'];
export const KNOWLEDGE_SOURCES = ['policy', 'manual', 'pos'];
export const PROCEDURE_STATUSES = ['draft', 'active', 'retired'];
// What a typed step does (Studio v2 §6.1). A step without one is prompt-only guidance.
export const STEP_ACTIONS = ['ask', 'tool', 'confirm', 'branch', 'respond'];
export const MEMORY_TYPES = ['knowledge', 'example', 'phrasing'];

const intentName = z.string().trim().regex(INTENT_NAME, 'an intent name is lower_snake_case');
const text = (max) => z.string().trim().min(1).max(max);
const optionalText = (max) => z.string().trim().max(max).nullish().transform((v) => (v ? v : null));
// Epoch milliseconds or an ISO date string; stored as epoch ms.
const when = z.union([z.number().int().nonnegative(), z.string().trim().min(4)])
  .nullish()
  .transform((v, ctx) => {
    if (v == null || v === '') return null;
    const ms = typeof v === 'number' ? v : Date.parse(v);
    if (!Number.isFinite(ms)) { ctx.addIssue({ code: 'custom', message: 'not a date' }); return z.NEVER; }
    return ms;
  });

/* ── Procedures ───────────────────────────────────────────── */

const SLOT_NAME = /^[a-z][a-z0-9_]{0,40}$/;

export const ProcedureStep = z.preprocess((raw) => {
  // args_from is the design's name for args_map: accept either.
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'args_from' in raw) {
    const { args_from: from, ...rest } = raw;
    return { ...rest, args_map: rest.args_map ?? from };
  }
  return raw;
}, z.object({
  no: z.number().int().min(1).max(50).optional(),
  action: z.enum(STEP_ACTIONS).nullish().transform((v) => v || null),
  // ask: the slot this step collects.
  slot: z.string().trim().regex(SLOT_NAME, 'a slot name is lower_snake_case').nullish().transform((v) => v || null),
  // branch: a condition over slots and tool results, e.g. "slots.quantity > 5", "tool.inventory_levels.ok".
  when: z.string().trim().max(200).nullish().transform((v) => v || null),
  // branch: the step to go to when the condition holds.
  goto: z.number().int().min(1).max(50).nullish().transform((v) => v ?? null),
  instruction: text(600),
  tool: z.string().trim().regex(TOOL_NAME).nullish().transform((v) => v || null),
  // Tool argument → where its value comes from: "{{slots.quantity}}", "{{customer.id}}", a literal.
  args_map: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/i), z.union([z.string().max(200), z.number(), z.boolean()])).default({}),
  // What must be known before the step runs: "slots.quantity", "customer.id", "confirmation".
  requires: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
  on_success: z.number().int().min(1).max(50).nullish().transform((v) => v ?? null),
  on_failure: z.number().int().min(1).max(50).nullish().transform((v) => v ?? null),
  next_intent: intentName.nullish().transform((v) => v || null),
}).strict().superRefine((s, ctx) => {
  if (s.action === 'ask' && !s.slot) ctx.addIssue({ code: 'custom', path: ['slot'], message: 'an ask step names the slot it collects' });
  if (s.action === 'tool' && !s.tool) ctx.addIssue({ code: 'custom', path: ['tool'], message: 'a tool step names its tool' });
  if (s.action === 'branch') {
    if (!s.when) ctx.addIssue({ code: 'custom', path: ['when'], message: 'a branch step needs a condition' });
    else if (!parseCondition(s.when)) ctx.addIssue({ code: 'custom', path: ['when'], message: 'write it as slots.x, !slots.x, slots.x == "value", slots.x > 3 or tool.name.ok, joined by and/or' });
    if (s.goto == null) ctx.addIssue({ code: 'custom', path: ['goto'], message: 'a branch step says which step to go to' });
  }
}));

export const Procedure = z.object({
  intent: intentName,
  version: z.number().int().min(1).optional(),
  status: z.enum(PROCEDURE_STATUSES).default('draft'),
  goal: text(500),
  preconditions: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
  steps: z.array(ProcedureStep).min(1).max(30),
}).strict().superRefine((p, ctx) => {
  p.steps.forEach((s, i) => {
    for (const key of ['on_success', 'on_failure', 'goto']) {
      if (s[key] != null && s[key] > p.steps.length) {
        ctx.addIssue({ code: 'custom', path: ['steps', i, key], message: `step ${s[key]} does not exist` });
      }
    }
  });
});

/* ── Step conditions ──────────────────────────────────────── */

const COND_TERM = /^(!)?\s*((?:slots|tool|customer)\.[a-z0-9_.]+)\s*(?:(==|!=|>=|<=|>|<)\s*(.+))?$/i;

/** A branch condition as [[term, …] or-groups of and-terms], or null when it does not parse. */
export function parseCondition(expr) {
  const groups = String(expr || '').trim().split(/\s+or\s+|\s*\|\|\s*/i).map((g) => g.split(/\s+and\s+|\s*&&\s*/i));
  const out = [];
  for (const g of groups) {
    const terms = [];
    for (const raw of g) {
      const m = COND_TERM.exec(raw.trim());
      if (!m) return null;
      let value = m[4] == null ? undefined : m[4].trim();
      if (value !== undefined) {
        if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
        else if (/^-?\d+(?:\.\d+)?$/.test(value)) value = Number(value);
        else if (/^(true|false)$/i.test(value)) value = value.toLowerCase() === 'true';
        else if (/^null$/i.test(value)) value = null;
        else return null;
      }
      terms.push({ not: Boolean(m[1]), path: m[2].toLowerCase(), op: m[3] || null, value });
    }
    out.push(terms);
  }
  return out.length ? out : null;
}

/* ── Knowledge ────────────────────────────────────────────── */

/**
 * Live numbers belong to the POS: a fact that states a price, a balance or a stock
 * count goes stale the moment the store changes it. Returns the reason and the tool
 * that serves the number, or null when the fact holds no live number.
 */
export function liveNumberIn(fact) {
  const s = String(fact || '');
  const money = /(?:₱|\bphp\b|\bp(?=\s?\d))\s?\d|\d[\d,]*(?:\.\d{1,2})?\s*(?:pesos?|piso|php)\b/i;
  if (/\b(?:balance|utang|balanse|outstanding|babayaran)\b/i.test(s) && /\d/.test(s)) {
    return { kind: 'balance', tool: 'customer_account', message: 'A customer balance changes with every order and payment: the agent reads it with customer_account.' };
  }
  if (money.test(s)) {
    return { kind: 'price', tool: 'product_informations', message: 'Prices change in the POS catalog: the agent reads them with product_informations. State the policy without the amount.' };
  }
  if (/\b\d+\b[^.]{0,40}\b(?:in stock|natitira|remaining)\b/i.test(s)
    || /\bstock\b[^.]*\d/i.test(s)) {
    return { kind: 'stock', tool: 'inventory_levels', message: 'Stock counts change all day: the agent reads them with product_informations or inventory_levels.' };
  }
  return null;
}

export const Knowledge = z.object({
  subject: text(120),
  fact: text(600),
  scope: z.string().trim().regex(SCOPE).default('general'),
  intents: z.array(intentName).max(20).default([]),
  source: z.enum(KNOWLEDGE_SOURCES).default('manual'),
  valid_from: when,
  valid_until: when,
  verified_by: optionalText(120),
}).strict().superRefine((k, ctx) => {
  const live = liveNumberIn(k.fact);
  if (live) ctx.addIssue({ code: 'custom', path: ['fact'], message: `${live.message} (POS tool: ${live.tool})`, params: { tool: live.tool, kind: live.kind } });
  if (/[.!?]\s+\S/.test(k.fact.replace(/\b(?:e\.g|i\.e|hal|Bb|G|Gng|St|Brgy|No)\.\s/gi, ' '))) {
    ctx.addIssue({ code: 'custom', path: ['fact'], message: 'one statement per fact: split this into separate facts' });
  }
  if (k.valid_from != null && k.valid_until != null && k.valid_until < k.valid_from) {
    ctx.addIssue({ code: 'custom', path: ['valid_until'], message: 'ends before it starts' });
  }
});

/* ── Examples ─────────────────────────────────────────────── */

// {{slots.quantity}}, {{tool.product_informations.price_display}}, {{customer.name}}
export const PLACEHOLDER = /\{\{\s*(slots|tool|customer)\.([a-z0-9_.]+)\s*\}\}/gi;
const ANY_BRACES = /\{\{([^}]*)\}\}/g;

export function placeholdersIn(template) {
  const out = [];
  for (const m of String(template || '').matchAll(PLACEHOLDER)) out.push({ source: m[1].toLowerCase(), path: m[2] });
  return out;
}

export const Example = z.object({
  intent: intentName,
  stage: z.enum(EXAMPLE_STAGES).default('respond'),
  language: z.enum(LANGUAGES).default('taglish'),
  customer: text(600),
  reply: text(1200),
  template: optionalText(1200),
  tone: z.array(z.string().trim().min(1).max(32)).max(8).default([]),
  quality: z.number().min(0).max(1).default(1),
}).strict().superRefine((e, ctx) => {
  if (!e.template) return;
  for (const m of e.template.matchAll(ANY_BRACES)) {
    if (!/^\s*(slots|tool|customer)\.[a-z0-9_.]+\s*$/i.test(m[1])) {
      ctx.addIssue({ code: 'custom', path: ['template'], message: `unknown placeholder {{${m[1]}}}: use {{slots.x}}, {{tool.name.field}} or {{customer.field}}` });
    }
  }
});

/* ── Phrasings ────────────────────────────────────────────── */

export const Phrasing = z.object({
  intent: intentName,
  text: text(400),
  language: z.enum(LANGUAGES).default('taglish'),
  prev_intent: intentName.nullish().transform((v) => v || null),
}).strict();

export const SCHEMAS = { knowledge: Knowledge, example: Example, phrasing: Phrasing };

/** Flatten a zod error into [{ path, message, tool? }] for an API response. */
export function issues(err) {
  return (err?.issues || []).map((i) => ({
    path: i.path.join('.'),
    message: i.message,
    ...(i.params?.tool ? { tool: i.params.tool } : {}),
  }));
}
