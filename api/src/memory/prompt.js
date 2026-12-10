// src/memory/prompt.js
// How typed memory reaches the models, and the price guard. Pure functions, tested
// without a database or a model (test/memory.test.js).
//
//   # PROCEDURE        the active procedure of the intent: goal, preconditions, steps
//   # FACTS            knowledge, one fact per line with its id
//   # STYLE EXAMPLES   real exchanges for tone and wording only, never facts
//
// Each block carries the memory ids, and memoryUsed() lists them for the trace and
// meta.loop, so a reviewer can see which memory shaped a reply.

const oneLine = (v, max = 300) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, max));

/** The procedure as numbered steps for a prompt, or '' when there is none. */
export function renderProcedure(proc) {
  if (!proc || !Array.isArray(proc.steps) || !proc.steps.length) return '';
  const head = [`id=${proc.id} · intent=${proc.intent} · v${proc.version}`];
  if (proc.goal) head.push(`Goal: ${oneLine(proc.goal)}`);
  if (proc.preconditions?.length) head.push(`Before starting: ${proc.preconditions.map((p) => oneLine(p, 120)).join('; ')}`);
  const steps = proc.steps.map((s, i) => {
    const kind = s.action === 'ask' && s.slot ? `[ask ${s.slot}] `
      : s.action === 'branch' && s.when ? `[if ${s.when} go to step ${s.goto}] `
      : s.action ? `[${s.action}] ` : '';
    const bits = [`${s.no || i + 1}. ${kind}${oneLine(s.instruction)}`];
    if (s.tool) bits.push(`tool ${s.tool}${s.args_map && Object.keys(s.args_map).length ? ` ${JSON.stringify(s.args_map)}` : ''}`);
    if (s.requires?.length) bits.push(`needs ${s.requires.join(', ')}`);
    if (s.on_failure) bits.push(`if it fails go to step ${s.on_failure}`);
    if (s.next_intent) bits.push(`then ${s.next_intent}`);
    return bits.join(' · ');
  });
  return [...head, ...steps].join('\n');
}

const filled = (v) => v !== undefined && v !== null && v !== '';

/**
 * Where the turn is in the procedure: each step marked done, failed or open, and the first
 * open step called out as the one to do now. Built from the slots gathered and the tools run
 * this turn, so the model does not re-ask a step that is done or skip one that is not.
 */
export function renderProcedureProgress(proc, { slots = {}, toolRuns = [], action = null } = {}) {
  if (!proc || !Array.isArray(proc.steps) || !proc.steps.length) return '';
  const runs = new Map((toolRuns || []).filter((r) => r?.tool).map((r) => [r.tool, r]));
  let current = null;
  const lines = proc.steps.map((s, i) => {
    const no = s.no || i + 1;
    let mark = 'open';
    if (s.action === 'ask' && s.slot) mark = filled(slots?.[s.slot]) ? `done (${s.slot} = ${String(slots[s.slot]).slice(0, 40)})` : 'open';
    else if (s.tool && runs.has(s.tool)) mark = runs.get(s.tool).ok === false ? 'failed' : 'done';
    else if ((s.action === 'confirm') && action === 'confirm') mark = 'now: asking for the yes/no';
    else if (s.requires?.length && s.requires.every((k) => filled(slots?.[k])) && !s.tool && s.action !== 'respond') mark = 'done';
    if (mark === 'open' && current == null) { current = no; mark = 'NOW'; }
    return `${no}. ${mark} · ${oneLine(s.instruction, 140)}`;
  });
  return `${lines.join('\n')}${current != null ? `\nDo step ${current} now. Do not repeat steps marked done.` : '\nEvery step is done: report the result and offer what comes next.'}`;
}

const factText = (r) => oneLine(r?.content?.fact || r?.user_text || r?.text || r?.response_text || '');

/** Knowledge rows as "[id] subject: fact" lines. */
export function renderFacts(rows = [], limit = 6) {
  return (rows || []).slice(0, limit).map((r) => {
    const subject = oneLine(r?.content?.subject || '', 60);
    return `[${r.id}] ${subject ? `${subject}: ` : ''}${factText(r)}`;
  }).filter((l) => !/\]\s*$/.test(l)).join('\n');
}

/** Examples as customer/reply pairs with ids, template and tone when the record has them. */
export function renderStyleExamples(rows = [], limit = 3) {
  const out = [];
  for (const e of (rows || []).slice(0, limit)) {
    const c = e?.content || {};
    const customer = oneLine(c.customer || e.user_text || e.text);
    const reply = oneLine(c.reply || e.response_text || e.reply, 400);
    if (!customer || !reply) continue;
    const meta = [c.stage && `stage ${c.stage}`, c.tone?.length && `tone ${c.tone.join(', ')}`].filter(Boolean).join(' · ');
    out.push(`[${e.id}]${meta ? ` (${meta})` : ''}\n    CUSTOMER: ${customer}\n    REPLY: ${reply}${c.template ? `\n    TEMPLATE: ${oneLine(c.template, 400)}` : ''}`);
  }
  return out.join('\n');
}

/** The memory ids a turn used, for the trace and meta.loop. */
export function memoryUsed({ procedure = null, knowledge = [], examples = [], promoted = [] } = {}) {
  const ids = (rows, n) => (rows || []).slice(0, n).map((r) => r?.id).filter(Boolean);
  return {
    procedure: procedure ? { id: procedure.id, intent: procedure.intent, version: procedure.version } : null,
    facts: ids(knowledge, 6),
    examples: ids(examples, 3),
    phrasings: ids(promoted, 6),
  };
}

/* ── Price guard ──────────────────────────────────────────── */

export const CATALOG_TOOLS = new Set(['water.products.list', 'product.inquiry']);

/** Products the catalog tools returned this turn: [{ name, category, price }]. */
export function catalogProducts({ toolRuns = [], toolResult = null } = {}) {
  const out = new Map();
  for (const run of [toolResult, ...(toolRuns || [])]) {
    if (!run || !CATALOG_TOOLS.has(run.tool) || run.ok === false) continue;
    const data = run.result?.data || run.data || run.result || {};
    for (const p of Array.isArray(data.products) ? data.products : []) {
      const price = Number(p.price_php ?? (p.price_cents != null ? p.price_cents / 100 : p.price));
      if (!p?.name || !Number.isFinite(price)) continue;
      out.set(`${p.name}|${price}`, { name: String(p.name), category: p.category || null, price, display: p.price_display || null });
    }
  }
  return [...out.values()];
}

const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim()
  .replace(/\bgallons?\b/g, 'gal').replace(/\bgalon(?:g)?\b/g, 'gal');
// Words that name no product by themselves.
const STOP = new Set(['gal', 'ng', 'na', 'po', 'the', 'a', 'an', 'of', 'per', 'isang', 'ang', 'sa', 'at', 'is', 'and', 'water', 'tubig', 'refill', 'php', 'pc', 'pcs']);

/** Price amounts in a reply with the clause each one sits in. */
export function priceMentions(reply) {
  const out = [];
  const re = /(?:₱|\bPHP\b|\bPhp\b|\bP)\s?(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)|(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s*(?:pesos?|piso)\b/g;
  const text = String(reply || '');
  for (const m of text.matchAll(re)) {
    const amount = Number(String(m[1] || m[2]).replace(/,/g, ''));
    if (!Number.isFinite(amount)) continue;
    const start = Math.max(text.lastIndexOf('\n', m.index), ...['.', '!', '?', ';'].map((c) => {
      const i = text.lastIndexOf(c, m.index);
      // "PHP 45.00": the decimal point is not a sentence end.
      return i > 0 && /\d/.test(text[i - 1] || '') && /\d/.test(text[i + 1] || '') ? -1 : i;
    }), -1) + 1;
    out.push({ amount, clause: text.slice(start, m.index + m[0].length) });
  }
  return out;
}

/**
 * Products a clause names: those sharing the most distinctive name words with it
 * ("round", "slim", "alkaline"; sizes and words like refill or gallon do not count).
 */
function productsNamedIn(clause, products) {
  const words = new Set(norm(clause).split(' '));
  const scored = products.map((p) => {
    const key = norm(p.name).split(' ').filter((w) => w && !STOP.has(w) && !/^\d+$/.test(w));
    return { p, n: key.filter((w) => words.has(w)).length };
  });
  const best = Math.max(0, ...scored.map((x) => x.n));
  return best ? scored.filter((x) => x.n === best).map((x) => x.p) : [];
}

/**
 * Check every price in a reply against the catalog this turn returned. A price must
 * be a catalog price, and when the clause names a product, that product's price.
 * Without catalog results this guard says nothing (the general grounding guard runs).
 * Returns { checked, ok, wrong: [{ amount, clause, expected? }] }.
 */
export function checkPrices(reply, products = []) {
  if (!products.length) return { checked: false, ok: true, wrong: [] };
  const wrong = [];
  for (const m of priceMentions(reply)) {
    const named = productsNamedIn(m.clause, products);
    const pool = named.length ? named : products;
    if (!pool.some((p) => Math.abs(p.price - m.amount) < 0.005)) {
      wrong.push({ amount: m.amount, clause: m.clause.trim(), ...(named.length ? { expected: named.map((p) => `${p.name} ${p.price}`) } : {}) });
    }
  }
  return { checked: true, ok: wrong.length === 0, wrong };
}

/** A safe price answer built only from the catalog, the products closest to the customer's words first. */
export function priceListReply(products = [], userText = '', { language = 'taglish', limit = 5 } = {}) {
  const q = norm(userText).split(' ').filter((w) => w && !STOP.has(w));
  const scored = products.map((p) => ({ p, s: q.filter((w) => norm(`${p.name} ${p.category || ''}`).split(' ').includes(w)).length }));
  scored.sort((a, b) => b.s - a.s || a.p.price - b.p.price);
  const lines = scored.slice(0, limit).map(({ p }) => `- ${p.name}: ${p.display || `PHP ${p.price.toFixed(2)}`}`);
  const head = language === 'english' ? 'Here are our current prices:' : 'Ito po ang aming kasalukuyang presyo:';
  const tail = language === 'english' ? 'Which one would you like?' : 'Alin po ang gusto ninyo?';
  return `${head}\n${lines.join('\n')}\n\n${tail}`;
}
