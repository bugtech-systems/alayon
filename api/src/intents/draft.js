// src/intents/draft.js
// One shape for an intent, whether a person writes it in the Studio form or the
// model drafts it from a proposal. checkIntent() is the single place that decides
// whether an intent is usable by the agent: it fixes what it safely can (unknown
// tools dropped, write tools forced to confirm, payload map built from slots) and
// reports the rest as errors and warnings the form shows next to each field.
//
// draftIntentFromProposal() asks the model for a complete intent, then runs the same
// checks, so a reviewer starts from a form that already passes or says what is left.
import { canonicalRef, slotOfRef } from '../session/slots.js';
import { z } from 'zod';
import { liveNumberIn } from '../memory/schemas.js';

export const INTENT_NAME = /^[a-z][a-z0-9_]{2,63}$/;
const SLOT_NAME = /^[a-z][a-z0-9_]{0,40}$/;
export const SLOT_TYPES = ['string', 'integer', 'number', 'boolean', 'date', 'phone'];
export const FLOW_MODES = ['guided', 'open'];

const str = (max) => z.string().trim().max(max);
const optStr = (max) => z.preprocess((v) => (v === '' || v === undefined ? null : v), z.string().trim().max(max).nullable()).default(null);

export const SlotDef = z.object({
  name: z.string().trim().regex(SLOT_NAME, 'lowercase letters, numbers and _'),
  type: z.enum(SLOT_TYPES).catch('string').default('string'),
  label: str(80).default(''),
  prompt: str(300).default(''),
  example: z.preprocess((v) => (v == null ? '' : String(v)), str(120)).default(''),
  required: z.preprocess((v) => v === true || v === 'true', z.boolean()),
  description: str(300).default(''),
  min: z.number().nullable().optional(),
  max: z.number().nullable().optional(),
});

export const DraftStep = z.object({
  instruction: str(600).min(3),
  tool: optStr(128),
});

export const IntentDraft = z.object({
  name: z.string().trim().regex(INTENT_NAME, 'lowercase letters, numbers and _ (3-64 chars)'),
  title: str(80).min(3, 'give it a short title'),
  description: str(500).min(10, 'describe when this intent applies (10+ characters)'),
  scope: z.string().trim().regex(/^[a-z][a-z0-9_]{1,40}$/).default('general'),
  flow_mode: z.enum(FLOW_MODES).catch('guided').default('guided'),
  priority: z.coerce.number().int().min(0).max(100).catch(0).default(0),
  confidence_threshold: z.coerce.number().min(0).max(1).nullable().catch(null).default(null),
  // Minimum example count is checked below so the form can report it alongside
  // independent fixes (for example an unknown tool name) in one response.
  examples: z.array(str(500)).max(50).default([]),
  slot_schema: z.array(SlotDef).max(12).default([]),
  tool_name: optStr(128),
  tool_payload_map: z.record(z.string(), z.string()).default({}),
  requires_tool: z.boolean().default(false),
  confirmation_required: z.boolean().default(false),
  confirmation_template: optStr(600),
  response_template: optStr(2000),
  fallback_message: optStr(600),
  next_intents: z.array(z.string().trim()).max(12).default([]),
  is_terminal: z.boolean().default(false),
  procedure_steps: z.array(DraftStep).max(12).default([]),
  knowledge_needed: z.array(str(300)).max(10).default([]),
});

const PLACEHOLDER = /\{\{\s*(slots|tool|customer)\.([a-z0-9_.]+)\s*\}\}/gi;

/**
 * Check and normalise an intent draft.
 * @param {object} raw
 * @param {object} ctx
 * @param {Map<string, object>} ctx.tools        POS tool specs by name ({ args, mutating, required_args })
 * @param {Array<{name:string, scope?:string}>} ctx.intents  the store's intents
 * @param {string[]} [ctx.utterances]            messages the intent must keep as examples
 * @param {string|null} [ctx.editing]            name of the intent being edited (no clash warning)
 * @param {number} [ctx.trained]                 approved training rows (phrasings, examples) already teaching this intent
 * @returns {{ ok: boolean, draft: object|null, checks: Array<{level:'error'|'warning'|'fixed', path:string, message:string}> }}
 */
export function checkIntent(raw, { tools = new Map(), intents = [], utterances = [], editing = null, trained = 0 } = {}) {
  const checks = [];
  const add = (level, path, message) => checks.push({ level, path, message });
  const parsed = IntentDraft.safeParse(raw || {});
  if (!parsed.success) {
    for (const i of parsed.error.issues) add('error', i.path.join('.'), i.message);
    return { ok: false, draft: null, checks };
  }
  const d = structuredClone(parsed.data);
  const intentNames = new Set(intents.map((i) => i.name));
  const scopes = new Set(intents.map((i) => i.scope).filter(Boolean));

  if (intentNames.has(d.name) && d.name !== editing) {
    add('warning', 'name', `${d.name} already exists: approving updates that intent as a new version.`);
  }
  if (scopes.size && !scopes.has(d.scope)) add('warning', 'scope', `${d.scope} is a new scope for this store.`);

  // Examples: every message the proposal came from stays, duplicates go.
  const seen = new Set();
  const examples = [];
  for (const e of [...d.examples, ...utterances]) {
    const k = String(e).trim().toLowerCase();
    if (k && !seen.has(k)) { seen.add(k); examples.push(String(e).trim()); }
  }
  if (examples.length > d.examples.length && d.examples.length) add('fixed', 'examples', 'Added the customer messages the proposal came from.');
  d.examples = examples.slice(0, 50);
  if (d.examples.length < 3) {
    if (d.examples.length + trained >= 3) add('warning', 'examples', `Few example messages on the intent itself; the classifier also learns from its ${trained} trained phrasings and examples in Memory.`);
    else add('error', 'examples', 'Add at least 3 example messages so the classifier can learn it.');
  }

  // Slots: unique names.
  const slotNames = new Set();
  d.slot_schema.forEach((s, i) => {
    if (slotNames.has(s.name)) add('error', `slot_schema.${i}.name`, `Slot ${s.name} is listed twice.`);
    slotNames.add(s.name);
    if (s.required && !s.prompt) add('warning', `slot_schema.${i}.prompt`, `Write the question the agent asks for ${s.name}.`);
  });

  // Tool: must exist; write tools always confirm; payload map uses known args and slots.
  if (d.tool_name && !tools.has(d.tool_name)) {
    add('fixed', 'tool_name', `${d.tool_name} is not a POS tool: removed.`);
    d.tool_name = null;
    d.tool_payload_map = {};
  }
  const tool = d.tool_name ? tools.get(d.tool_name) : null;
  d.requires_tool = Boolean(tool);
  if (tool) {
    const args = Object.keys(tool.args || {});
    const map = {};
    for (const [arg, slot] of Object.entries(d.tool_payload_map)) {
      if (!args.includes(arg)) { add('fixed', `tool_payload_map.${arg}`, `${d.tool_name} has no argument ${arg}: removed.`); continue; }
      const read = slotOfRef(canonicalRef(slot, { bareIsSlot: true }));
      if (read && !slotNames.has(read)) { add('warning', `tool_payload_map.${arg}`, `${arg} reads slot ${read}, which the intent does not collect.`); }
      map[arg] = slot;
    }
    for (const arg of args) {
      if (!(arg in map) && slotNames.has(arg)) { map[arg] = arg; add('fixed', `tool_payload_map.${arg}`, `Mapped ${arg} from the slot of the same name.`); }
    }
    d.tool_payload_map = map;
    const required = Array.isArray(tool.required_args) ? tool.required_args : [];
    for (const arg of required) {
      if (!(arg in map) && !['contact_number', 'customer_id'].includes(arg)) add('warning', `tool_payload_map.${arg}`, `${d.tool_name} needs ${arg}: add a slot for it.`);
    }
    if (tool.mutating) {
      if (!d.confirmation_required) add('fixed', 'confirmation_required', `${d.tool_name} changes POS data: the customer confirms first.`);
      d.confirmation_required = true;
      if (!d.confirmation_template) add('warning', 'confirmation_template', 'Write the confirmation question, e.g. "Itutuloy ko po ba ang order na {{slots.quantity}} galon?"');
    }
  } else {
    d.tool_payload_map = {};
  }

  // Next intents must exist (or be this intent).
  const keepNext = d.next_intents.filter((n) => intentNames.has(n) || n === d.name);
  if (keepNext.length < d.next_intents.length) {
    add('fixed', 'next_intents', `Removed unknown next intents: ${d.next_intents.filter((n) => !keepNext.includes(n)).join(', ')}.`);
  }
  d.next_intents = [...new Set(keepNext)];

  // Templates: placeholders must resolve; live numbers come from the POS, never the template.
  for (const field of ['response_template', 'confirmation_template']) {
    const text = d[field];
    if (!text) continue;
    for (const [, kind, key] of text.matchAll(PLACEHOLDER)) {
      const root = key.split('.')[0];
      if (kind.toLowerCase() === 'slots' && !slotNames.has(root)) add('warning', field, `{{slots.${key}}} is not a slot of this intent.`);
      if (kind.toLowerCase() === 'tool' && !tool) add('warning', field, `{{tool.${key}}} needs a tool on this intent.`);
    }
    const live = liveNumberIn(text.replace(PLACEHOLDER, ''));
    if (live) add('warning', field, `${live.message}`);
  }

  // Suggested procedure steps: unknown tools dropped.
  d.procedure_steps = d.procedure_steps.map((s, i) => {
    if (s.tool && !tools.has(s.tool)) { add('fixed', `procedure_steps.${i}.tool`, `${s.tool} is not a POS tool: removed from the step.`); return { ...s, tool: null }; }
    return s;
  });

  return { ok: !checks.some((c) => c.level === 'error'), draft: d, checks };
}

/* ── Drafting from a proposal ──────────────────────────────── */

const SYSTEM = `You design intents for a store's customer chat agent (Philippine store; customers write Tagalog, English or Taglish).
Return ONE JSON object, no prose, with exactly these keys:
{
 "name": "snake_case, 3-64 chars, verb or topic first, e.g. delivery_schedule",
 "title": "short human title",
 "description": "when this intent applies and what the agent does, 1-3 sentences",
 "scope": "one of the existing scopes when it fits",
 "flow_mode": "guided (collects slots step by step) or open (answers in one turn)",
 "priority": 0,
 "confidence_threshold": 0.6,
 "examples": ["8-15 varied customer messages in Tagalog, English and Taglish"],
 "slot_schema": [{"name":"snake_case","type":"string|integer|number|boolean|date|phone","label":"","prompt":"question in Taglish","example":"","required":true,"description":""}],
 "tool_name": "one POS tool name from TOOLS or null",
 "tool_payload_map": {"tool_arg": "slot_name"},
 "confirmation_required": false,
 "confirmation_template": "question that confirms before a write tool, or null",
 "response_template": "reply shape using {{slots.x}} and {{tool.x}}; never write prices, balances or stock numbers",
 "fallback_message": "what to say when the tool fails",
 "next_intents": ["existing intent names a customer usually asks next"],
 "is_terminal": false,
 "procedure_steps": [{"instruction":"what the agent does","tool":"tool name or null"}],
 "knowledge_needed": ["facts the store should add to Knowledge for this intent"]
}
Rules: use only tools from TOOLS and intents from INTENTS. A tool that writes to the POS needs confirmation_required true.
Do not invent store facts, prices or phone numbers.
When RATED REPLIES are given, staff rated those replies to similar messages: shape the intent and its response_template
like the good ones, avoid what the bad ones did, and follow the staff notes.`;

function promptFor({ utterances, intents, tools, suggestedName, rated = null }) {
  const toolLines = [...tools.values()].slice(0, 60).map((t) =>
    `- ${t.name}${t.mutating ? ' (writes)' : ''}: ${String(t.description || '').slice(0, 140)} args=[${Object.keys(t.args || {}).join(', ')}]`);
  const intentLines = intents.slice(0, 80).map((i) => `- ${i.name} (${i.scope || 'general'}): ${String(i.description || '').slice(0, 100)}`);
  return [
    `CUSTOMER MESSAGES (${utterances.length}):`, ...utterances.slice(0, 25).map((u) => `- ${u}`),
    '', `SUGGESTED NAME: ${suggestedName || 'none'}`,
    '', 'TOOLS:', ...toolLines,
    '', 'INTENTS:', ...intentLines,
    ...ratedLines(rated),
  ].join('\n');
}

/** Rated replies to similar messages, with the staff notes: what to write like and what to avoid. */
function ratedLines(rated) {
  const good = rated?.good || [];
  const bad = rated?.bad || [];
  if (!good.length && !bad.length) return [];
  const line = (r) => `- customer: "${r.customer}" → reply: "${r.reply}"${r.note ? ` (note: ${r.note})` : ''}${r.intent ? ` [${r.intent}]` : ''}`;
  return ['', 'RATED REPLIES (good, write like these):', ...good.map(line), ...(bad.length ? ['RATED REPLIES (bad, avoid):', ...bad.map(line)] : [])];
}

function parseJson(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { /* try the outermost object */ }
  const m = /\{[\s\S]*\}/.exec(String(text));
  if (!m) return null;
  try { return JSON.parse(m[0]); } catch { return null; }
}

/** A plain draft when the model is unavailable: the reviewer fills in the rest. */
export function baselineDraft({ utterances, suggestedName }) {
  const name = INTENT_NAME.test(suggestedName || '') ? suggestedName : 'new_intent';
  return {
    name, title: name.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()),
    description: `Customers ask: "${String(utterances[0] || '').slice(0, 200)}". Describe what the agent should do.`,
    scope: 'general', flow_mode: 'open', examples: utterances.slice(0, 50),
  };
}

/** Bring a model's JSON into the draft shape: fill gaps, coerce obvious types. */
function shape(raw, fallback) {
  const d = { ...fallback, ...(raw && typeof raw === 'object' ? raw : {}) };
  if (typeof d.name === 'string') d.name = d.name.trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  if (!INTENT_NAME.test(d.name || '')) d.name = fallback.name;
  for (const k of ['examples', 'next_intents', 'knowledge_needed']) if (!Array.isArray(d[k])) d[k] = d[k] ? [String(d[k])] : [];
  d.examples = d.examples.map((e) => (typeof e === 'string' ? e : e?.text || '')).filter(Boolean);
  d.knowledge_needed = d.knowledge_needed.map(String);
  if (!Array.isArray(d.slot_schema)) d.slot_schema = [];
  d.slot_schema = d.slot_schema.filter((s) => s && typeof s === 'object').map((s) => ({
    ...s, name: String(s.name || '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_'), required: s.required === true || s.required === 'true',
  })).filter((s) => s.name);
  if (!Array.isArray(d.procedure_steps)) d.procedure_steps = [];
  d.procedure_steps = d.procedure_steps
    .map((s) => (typeof s === 'string' ? { instruction: s, tool: null } : { instruction: String(s?.instruction || ''), tool: s?.tool || null }))
    .filter((s) => s.instruction.length >= 3);
  if (!d.tool_payload_map || typeof d.tool_payload_map !== 'object' || Array.isArray(d.tool_payload_map)) d.tool_payload_map = {};
  d.tool_payload_map = Object.fromEntries(Object.entries(d.tool_payload_map).map(([k, v]) => [k, String(v)]));
  for (const k of ['confirmation_required', 'is_terminal']) d[k] = d[k] === true || d[k] === 'true';
  if (!d.title || String(d.title).trim().length < 3) d.title = fallback.title;
  if (!d.description || String(d.description).trim().length < 10) d.description = fallback.description;
  if (d.tool_name === '' || d.tool_name === 'null') d.tool_name = null;
  return d;
}

/**
 * Draft a complete intent for a proposal cluster.
 * @param {object} p
 * @param {string[]} p.utterances
 * @param {string|null} p.suggestedName
 * @param {Map<string, object>} p.tools
 * @param {Array<{name, scope, description}>} p.intents
 * @param {(req:{system:string,prompt:string}) => Promise<{text:string, model?:string}>} p.llm
 */
export async function draftIntentFromProposal({ utterances, suggestedName, tools, intents, llm, rated = null }) {
  const fallback = baselineDraft({ utterances, suggestedName });
  const t0 = Date.now();
  let raw = null;
  let model = null;
  let llmError = null;
  try {
    const out = await llm({ system: SYSTEM, prompt: promptFor({ utterances, intents, tools, suggestedName, rated }) });
    model = out?.model || null;
    raw = parseJson(out?.text);
    if (!raw) llmError = 'the model did not return JSON';
  } catch (e) {
    llmError = e?.message || String(e);
  }
  let result = checkIntent(shape(raw, fallback), { tools, intents, utterances });
  if (!result.draft) {
    // The model's draft does not fit the shape: start from the baseline and say why.
    const why = result.checks.map((c) => `${c.path}: ${c.message}`).join('; ');
    result = checkIntent(fallback, { tools, intents, utterances });
    result.checks.unshift({ level: 'warning', path: '', message: `The model's draft was unusable (${why}): starting from the customer messages.` });
    raw = null;
  }
  if (llmError) result.checks.unshift({ level: 'warning', path: '', message: `Drafted without the model (${llmError}): fill in the form.` });
  return { ...result, model, ms: Date.now() - t0, drafted_by: raw ? 'model' : 'baseline' };
}
