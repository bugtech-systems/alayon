// The final response contract (Studio v2 §10). Every turn gets a ResponsePlan built from what
// the turn did: the process (did), grounded tool results (found), the composed answer, what
// is still needed, what awaits a yes, and where the flow goes next. An intent with a reply
// template gets its reply rendered from the plan; the plan is always in the trace.
//
// ResponsePlan = { did: string[], found: {label, value, source}[], answer: string,
//                  needs?: string[], confirm?: {action, summary}, next?: string[] }

import { itemName, itemFields } from './toolData.js';

const MAX_FOUND = 12;
const MAX_VALUE = 160;

const humanize = (key) => String(key).replace(/[_.]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase()).trim();
const scalar = (v) => ['string', 'number', 'boolean'].includes(typeof v);
const text = (v) => {
  const s = typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v);
  return s.length > MAX_VALUE ? `${s.slice(0, MAX_VALUE - 1)}…` : s;
};

/** One line saying what a tool run did ("Stock of an item", "Place an order (failed: sold out)"). */
export function describeRun(run, spec = null) {
  const base = String(spec?.title || spec?.description || run?.tool || 'tool').split(/(?<=[.!?])\s/)[0]
    .replace(/\s*\([^)]*\)/g, '').replace(/[.!?]$/, '').trim();
  if (run?.preview) return `${base} (preview)`;
  if (run?.ok === false) return `${base} (failed${run?.error ? `: ${text(run.error)}` : ''})`;
  return base;
}

/**
 * Facts a tool run returned: scalar fields, one level of nesting, list sizes and list items.
 * A tool spec may name its fields (output.fields), which then come first and alone.
 */
export function factsOf(run, spec = null) {
  const data = run?.data ?? run?.result?.data;
  if (!data || typeof data !== 'object' || run?.ok === false) return [];
  const source = `tool:${run.tool}`;
  const out = [];
  const add = (label, value) => {
    if (value == null || value === '' || out.length >= MAX_FOUND) return;
    out.push({ label, value: text(value), source });
  };
  const fields = Array.isArray(spec?.output?.fields) ? spec.output.fields : null;
  if (fields?.length) {
    for (const path of fields) add(humanize(path), path.split('.').reduce((o, k) => (o == null ? o : o[k]), data));
    return out;
  }
  for (const [key, value] of Object.entries(Array.isArray(data) ? { results: data } : data)) {
    if (key.startsWith('_') || (/(^|_)(id|ids)$/.test(key) && !/order|reference/.test(key))) continue;
    if (scalar(value)) add(humanize(key), value);
    else if (Array.isArray(value)) {
      add(humanize(key), `${value.length}`);
      // Each item as "name: its first quoted field" (or the name alone), so {{found}} lists
      // the products or orders themselves. Every value is quoted from the data, so the
      // source check below keeps it.
      for (const item of value.slice(0, 8)) {
        if (scalar(item)) { add(humanize(key), item); continue; }
        const name = itemName(item);
        const [field] = itemFields(item, 1);
        if (name && field) add(name.value, field[1]);
        else if (name) add(humanize(key), name.value);
      }
    }
    else if (value && typeof value === 'object') {
      for (const [inner, v] of Object.entries(value)) if (scalar(v)) add(humanize(`${key} ${inner}`), v);
    }
  }
  return out;
}

/** The plan for this turn, from its tool runs, slots and composed reply. */
export function buildResponsePlan({
  intent = null, action = 'respond', toolRuns = [], answer = '', missingSlots = [],
  awaiting = null, confirmArgs = {}, toolSpec = () => null,
}) {
  const runs = Array.isArray(toolRuns) ? toolRuns : [];
  const schema = new Map((Array.isArray(intent?.slot_schema) ? intent.slot_schema : [])
    .map((slot) => (typeof slot === 'string' ? [slot, { name: slot }] : [slot?.name, slot])));
  const plan = {
    did: runs.map((run) => describeRun(run, toolSpec(run.tool))),
    found: runs.flatMap((run) => factsOf(run, toolSpec(run.tool))).slice(0, MAX_FOUND),
    answer: String(answer || '').trim(),
  };
  const needs = (missingSlots || []).map((slot) => {
    const name = typeof slot === 'string' ? slot : slot?.name;
    const def = schema.get(name) || {};
    return String(def.prompt || def.ask || humanize(name || 'detail'));
  }).filter(Boolean);
  if (needs.length && action === 'ask') plan.needs = needs;
  if (awaiting === 'confirmation' || action === 'confirm') {
    plan.confirm = {
      action: intent?.description || intent?.name || 'this action',
      summary: Object.fromEntries(Object.entries(confirmArgs || {})
        .filter(([, v]) => scalar(v)).map(([k, v]) => [humanize(k), text(v)])),
    };
  }
  const next = Array.isArray(intent?.next_intents) ? intent.next_intents.filter(Boolean) : [];
  if (next.length) plan.next = next;
  return plan;
}

/**
 * Guard: a found value stays only when its source holds it. Tool facts are checked against
 * that tool's run data in this turn; anything else (no source, unknown source) is dropped.
 */
export function checkPlanSources(plan, { toolRuns = [], knowledge = [] } = {}) {
  const dataBy = new Map();
  for (const run of toolRuns || []) {
    if (run?.ok === false) continue;
    const prev = dataBy.get(run.tool) || '';
    dataBy.set(run.tool, prev + JSON.stringify(run?.data ?? run?.result?.data ?? null).toLowerCase());
  }
  const knowledgeText = (knowledge || []).map((k) => JSON.stringify(k)).join('\n').toLowerCase();
  const kept = [];
  const dropped = [];
  for (const fact of plan?.found || []) {
    const value = String(fact?.value ?? '').toLowerCase().replace(/…$/, '');
    const [kind, name] = String(fact?.source || '').split(/:(.*)/s);
    const haystack = kind === 'tool' ? dataBy.get(name) : kind === 'knowledge' ? knowledgeText : null;
    // A list size or yes/no is derived from the data, not quoted from it.
    const derived = /^\d+$/.test(value) || value === 'yes' || value === 'no';
    if (haystack && value && (haystack.includes(value) || (derived && haystack.length > 4))) kept.push(fact);
    else dropped.push({ ...fact, reason: haystack ? 'not_in_source' : 'no_source' });
  }
  return { plan: { ...plan, found: kept }, dropped };
}

/* ── Templates: plain placeholders ──
 * Authors write only {{name}} and {{a.b}}. A list renders in one fixed shape: facts
 * ({label, value}) as one "• label: value" line each, anything else joined with ", ".
 * Empty values render as nothing.
 *
 * Legacy only (rendered, never accepted on save; see templateSyntaxError):
 *   {{.}}  {{name | join}}  {{name | join:" · "}}  {{#name}}…{{/name}}  {{^name}}…{{/name}}
 */
const SECTION_OR_FILTER = /\{\{\s*[#^/]|\{\{[^}]*\|[^}]*\}\}|\{\{\s*\.\s*\}\}/;

/** Why a reply template can't be saved, or null when it uses plain placeholders only. */
export function templateSyntaxError(template) {
  if (template == null || template === '') return null;
  if (typeof template !== 'string') return 'The answer template must be text.';
  if (SECTION_OR_FILTER.test(template)) {
    return 'The answer template can only use plain placeholders such as {{did}}, {{found}} and {{answer}}. Remove sections ({{#…}}, {{^…}}, {{/…}}), filters (| join) and {{.}}.';
  }
  return null;
}

const isFact = (v) => v && typeof v === 'object' && 'label' in v && 'value' in v;
const factLine = (f) => `• ${f.label}: ${f.value}`;
const lookup = (stack, path) => {
  if (path === '.') return stack[stack.length - 1];
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    const ctx = stack[i];
    if (ctx && typeof ctx === 'object') {
      const head = path.split('.')[0];
      if (head in ctx) return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), ctx);
    }
  }
  return undefined;
};
const empty = (v) => v == null || v === false || v === '' || (Array.isArray(v) && !v.length);

function renderSection(tpl, stack) {
  const sectionRe = /\{\{([#^])\s*([\w.]+)\s*\}\}([\s\S]*?)\{\{\/\s*\2\s*\}\}/g;
  let out = tpl.replace(sectionRe, (_, kind, name, inner) => {
    const value = lookup(stack, name);
    if (kind === '^') return empty(value) ? renderSection(inner, stack) : '';
    if (empty(value)) return '';
    if (Array.isArray(value)) return value.map((item) => renderSection(inner, [...stack, item])).join('');
    return renderSection(inner, typeof value === 'object' ? [...stack, value] : stack);
  });
  out = out.replace(/\{\{\s*([\w.]+|\.)\s*(?:\|\s*join(?::\s*"([^"]*)")?\s*)?\}\}/g, (_, name, sep, at, whole) => {
    const value = lookup(stack, name);
    if (value == null) return '';
    if (Array.isArray(value)) {
      if (!value.length) return '';
      if (sep == null && value.every(isFact)) {
        // The fact lines sit on lines of their own, without adding blank lines.
        const before = /(^|\n)[ \t]*$/.test(whole.slice(0, at)) ? '' : '\n';
        const after = /^[ \t]*(\n|$)/.test(whole.slice(at + _.length)) ? '' : '\n';
        return `${before}${value.map(factLine).join('\n')}${after}`;
      }
      return value.map((v) => (isFact(v) ? `${v.label}: ${v.value}` : typeof v === 'object' ? '' : String(v))).filter(Boolean).join(sep ?? ', ');
    }
    return typeof value === 'object' ? '' : String(value);
  });
  return out;
}

export function renderTemplate(template, view = {}) {
  const text = String(template || '');
  // Plain templates render line by line, so a line whose placeholders were all empty goes
  // away instead of leaving a blank line. Legacy sections may span lines: render them whole.
  const rendered = SECTION_OR_FILTER.test(text)
    ? renderSection(text, [view])
    : text.split('\n').map((line) => {
      const out = renderSection(line, [view]);
      return /\{\{/.test(line) && !out.trim() ? null : out;
    }).filter((line) => line !== null).join('\n');
  return rendered
    .split('\n').map((line) => line.trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The intent's reply template, if it has one. */
export function replyTemplateOf(intent) {
  const t = intent?.metadata?.reply_template;
  return typeof t === 'string' && t.trim() ? t : null;
}
