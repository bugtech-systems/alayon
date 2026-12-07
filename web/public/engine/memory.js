// Three separate memories, each with its own retrieval and learning rules.
//   Procedures - how to carry out an intent (ordered steps, tools, confirmations).
//   Knowledge  - verified facts and policies the agent may quote.
//   Examples   - phrasings mapped to intents (and sometimes a model reply).
// Feedback moves an item's weight; weight scales its retrieval score.

import { TextIndex, uid } from './text.js';

export const STORES = ['procedures', 'knowledge', 'examples'];

export const STORE_INFO = {
  procedures: { label: 'Procedures', one: 'procedure', blurb: 'How each intent is carried out: slots to collect, tools to call, when to confirm.' },
  knowledge: { label: 'Knowledge', one: 'fact', blurb: 'Verified store facts and policies the agent can quote.' },
  examples: { label: 'Examples', one: 'example', blurb: 'Customer phrasings linked to intents, with optional model replies.' },
};

const WEIGHT_MIN = 0.1;
const WEIGHT_MAX = 2;
export const weightFactor = (w = 1) => 0.7 + 0.3 * Math.min(WEIGHT_MAX, Math.max(WEIGHT_MIN, w));

const cache = new WeakMap();
function indexFor(list, textOf) {
  const sig = list.length + ':' + list.reduce((s, x) => s + (x.updatedAt || 0), 0);
  const hit = cache.get(list);
  if (hit && hit.sig === sig) return hit.index;
  const index = new TextIndex(list.filter((x) => x.active !== false), textOf);
  cache.set(list, { sig, index });
  return index;
}

export function searchExamples(memory, query, k = 12) {
  const idx = indexFor(memory.examples, (e) => e.user);
  return idx.search(query, k).map((h) => ({ item: h.doc, store: 'examples', sim: h.score, score: h.score * weightFactor(h.doc.weight) }));
}

export function searchKnowledge(memory, query, k = 3) {
  const idx = indexFor(memory.knowledge, (d) => `${d.title} ${d.title} ${d.text} ${(d.tags || []).join(' ')}`);
  return idx.search(query, k).map((h) => ({ item: h.doc, store: 'knowledge', sim: h.score, score: h.score * weightFactor(h.doc.weight) }));
}

export function procedureFor(memory, intent) {
  return memory.procedures
    .filter((p) => p.intent === intent && p.active !== false)
    .sort((a, b) => (b.weight || 1) - (a.weight || 1))[0] || null;
}

// Builds a default procedure from an intent definition.
export function procedureFromIntent(intent, source = 'seed') {
  const steps = [];
  const required = (intent.slots || []).filter((s) => s.required).map((s) => s.name);
  const optional = (intent.slots || []).filter((s) => !s.required).map((s) => s.name);
  if (required.length || optional.length) steps.push({ type: 'collect', slots: required, optional, text: required.length ? `Collect ${required.join(', ')}` : 'Use any details the customer gave' });
  if (intent.confirm) steps.push({ type: 'confirm', text: 'Read back the details and wait for a yes', tool: intent.quoteTool || null });
  if (intent.tool) steps.push({ type: 'tool', tool: intent.tool, text: `Call ${intent.tool}` });
  steps.push({ type: 'respond', text: intent.template || defaultTemplate(intent) });
  if ((intent.next || []).length) steps.push({ type: 'suggest', text: `Offer next: ${intent.next.slice(0, 3).join(', ')}` });
  return {
    id: uid('proc'), intent: intent.name, title: titleCase(intent.name), steps,
    weight: 1, good: 0, bad: 0, uses: 0, source, updatedAt: Date.now(),
  };
}

function defaultTemplate(intent) {
  if (intent.tool) return '{{summary}}';
  return '{{knowledge}}';
}

export const titleCase = (s) => String(s || '').replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

export function touch(item) {
  item.updatedAt = Date.now();
  return item;
}

function nudge(item, delta) {
  const before = item.weight ?? 1;
  item.weight = Math.round(Math.min(WEIGHT_MAX, Math.max(WEIGHT_MIN, before + delta)) * 100) / 100;
  touch(item);
  return { before, after: item.weight };
}

// Applies a rating to every memory item a turn relied on. Returns a change log.
export function applyFeedback(state, trace, { rating, correctIntent, note, variant } = {}) {
  const m = state.memory;
  const changes = [];
  const find = (store, id) => m[store].find((x) => x.id === id);
  const good = rating === 'good';
  for (const it of trace.iterations || []) {
    const wrongIntent = correctIntent && correctIntent !== it.intent;
    for (const ref of it.used || []) {
      const item = find(ref.store, ref.id);
      if (!item) continue;
      // A bad rating hurts the item more when it pointed at the wrong intent.
      const delta = good ? 0.12 : ref.store === 'examples' && wrongIntent ? -0.3 : -0.15;
      const { before, after } = nudge(item, delta);
      if (good) item.good = (item.good || 0) + 1; else item.bad = (item.bad || 0) + 1;
      changes.push({ kind: 'weight', store: ref.store, id: item.id, label: item.title || item.user || item.intent, before, after });
    }
    if (wrongIntent && it.clause) {
      const ex = { id: uid('ex'), intent: correctIntent, user: it.clause, response: null, prev: it.prev || null, dialect: trace.dialect, weight: 1.2, good: 1, bad: 0, uses: 0, source: 'feedback', updatedAt: Date.now() };
      m.examples.push(ex);
      changes.push({ kind: 'added', store: 'examples', id: ex.id, label: `“${ex.user}” → ${correctIntent}` });
    }
  }
  if (good && variant && trace.iterations?.length) {
    const it = trace.iterations[trace.iterations.length - 1];
    const ex = { id: uid('ex'), intent: it.intent, user: it.clause || trace.input, response: variant.text, style: variant.style, prev: it.prev || null, dialect: trace.dialect, weight: 1.3, good: 1, bad: 0, uses: 0, source: 'feedback', updatedAt: Date.now() };
    m.examples.push(ex);
    changes.push({ kind: 'added', store: 'examples', id: ex.id, label: `Reply style “${variant.style}” saved for ${it.intent}` });
  }
  state.feedback.push({ id: uid('fb'), sessionId: trace.sessionId, turnId: trace.id, rating, correctIntent: correctIntent || null, note: note || '', at: Date.now(), changes });
  trace.feedback = { rating, correctIntent: correctIntent || null, note: note || '', changes };
  return changes;
}

// Turns an accepted training-mode proposal into memory.
export function acceptProposal(state, proposal) {
  const d = proposal.draft;
  if (proposal.kind === 'intent') {
    if (!state.intents.find((i) => i.name === d.name)) {
      state.intents.push({ ...d, source: 'proposal' });
      state.memory.procedures.push(procedureFromIntent(d, 'proposal'));
    }
    for (const u of proposal.examples || []) {
      state.memory.examples.push({ id: uid('ex'), intent: d.name, user: u, response: null, weight: 1, good: 0, bad: 0, uses: 0, source: 'proposal', updatedAt: Date.now() });
    }
  } else if (proposal.kind === 'example') {
    state.memory.examples.push({ id: uid('ex'), ...d, weight: 1, good: 0, bad: 0, uses: 0, source: 'proposal', updatedAt: Date.now() });
  }
  proposal.status = 'accepted';
  proposal.resolvedAt = Date.now();
}
