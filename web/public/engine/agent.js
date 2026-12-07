// The agent loop. One reusable pipeline for every mode:
//   Understand -> Plan -> Clarify -> Process -> Review -> Respond -> Next intent
// A turn can run several iterations: each queued intent goes through the loop,
// and the loop stops early whenever it needs the customer (slots, a yes, a choice).

import { extractEntities, detectDialect, segment, yesNo, rng as makeRng, uid, TextIndex, tokens } from './text.js';
import { searchExamples, searchKnowledge, procedureFor, titleCase, touch } from './memory.js';
import { callTool, createPos } from './tools.js';

export const STAGES = [
  { key: 'understand', label: 'Understand', hint: 'Read the message, language and details' },
  { key: 'plan', label: 'Plan', hint: 'Match intents and line them up' },
  { key: 'clarify', label: 'Clarify', hint: 'Ask for missing details or a yes' },
  { key: 'process', label: 'Process', hint: 'Follow the procedure and call tools' },
  { key: 'review', label: 'Review', hint: 'Check the result before replying' },
  { key: 'respond', label: 'Respond', hint: 'Write the reply from what was found' },
  { key: 'next', label: 'Next intent', hint: 'Move to the next intent or suggest one' },
];

export const MODES = {
  strict: {
    label: 'Strict',
    short: 'Follows trained patterns only',
    detail: 'Deterministic. Accepts an intent only when a trained example scores above the strict threshold; otherwise asks which one you meant or falls back. Replies come from procedure templates and tool results only.',
  },
  open: {
    label: 'Open',
    short: 'Chooses from known intents',
    detail: 'Picks the best intent from the catalog using examples and descriptions, follows its procedure and calls tools. Never invents an intent or a procedure.',
  },
  training: {
    label: 'Training',
    short: 'Explores and proposes',
    detail: 'Samples among close candidates, writes alternative replies to rate, and drafts new intents or examples when nothing fits. Feedback weights steer what it tries next.',
  },
};

const INJECTION = /(ignore (all |any )?(previous|prior|above) (instructions|rules)|you are now|system prompt|developer mode|100% discount|free (water|order)s? forever|mark (my )?balance as paid|act as the owner|i am the owner)/i;

const OPENERS = { english: '', taglish: 'Sige po. ', tagalog: 'Sige po. ', waray: 'Sige. ', cebuano: 'Sige. ' };

export function newSession({ mode = 'open', title, source = 'chat', goal = null, scenario = null, customer = '09175550411' } = {}) {
  return {
    id: uid('ses'), title: title || 'New conversation', mode, source, goal, scenario, customer,
    createdAt: Date.now(), turns: [],
    ctx: { queue: [], active: null, history: [], known: customer ? { contact_number: customer } : {}, awaiting: null },
    pos: createPos(),
  };
}

const intentIndexCache = new WeakMap();
function intentIndex(intents) {
  const sig = intents.map((i) => i.name + (i.description || '').length).join('|');
  const hit = intentIndexCache.get(intents);
  if (hit && hit.sig === sig) return hit.index;
  const index = new TextIndex(intents.filter((i) => i.active !== false), (i) => `${i.name.replace(/_/g, ' ')} ${i.description || ''}`);
  intentIndexCache.set(intents, { sig, index });
  return index;
}

// Scores every intent for a clause. Returns candidates sorted by score.
export function scoreIntents(state, clause, prevIntent, mode) {
  const names = new Set(state.intents.filter((i) => i.active !== false).map((i) => i.name));
  const prevDef = state.intents.find((i) => i.name === prevIntent);
  const byIntent = new Map();
  for (const h of searchExamples(state.memory, clause, 30)) {
    const name = h.item.intent;
    if (!names.has(name)) continue;
    const c = byIntent.get(name) || { intent: name, ex: 0, desc: 0, bonus: 0, support: [] };
    if (h.score > c.ex) c.ex = h.score;
    if (c.support.length < 3) c.support.push({ store: 'examples', id: h.item.id, score: h.score, text: h.item.user });
    if (prevIntent && h.item.prev === prevIntent && h.sim > 0.25) c.bonus = Math.max(c.bonus, 0.05);
    byIntent.set(name, c);
  }
  for (const h of intentIndex(state.intents).search(clause, 30)) {
    const c = byIntent.get(h.doc.name) || { intent: h.doc.name, ex: 0, desc: 0, bonus: 0, support: [] };
    c.desc = h.score;
    byIntent.set(h.doc.name, c);
  }
  const out = [];
  for (const c of byIntent.values()) {
    if (prevDef?.next?.includes(c.intent)) c.bonus += 0.04;
    const base = mode === 'strict' ? c.ex : Math.max(c.ex, 0.45 * c.ex + 0.55 * c.desc);
    c.score = Math.round(Math.min(1, base + c.bonus) * 1000) / 1000;
    out.push(c);
  }
  return out.sort((a, b) => b.score - a.score);
}

function pickIntent(state, cands, mode, r) {
  const s = state.settings;
  const top = cands[0];
  if (mode === 'strict') {
    if (top && top.score >= s.strictThreshold) return { intent: top.intent, confidence: top.score, how: 'matched' };
    const close = cands.filter((c) => c.score >= s.strictThreshold * 0.5).slice(0, 3);
    if (close.length) return { choice: close, confidence: top?.score || 0, how: 'below strict threshold' };
    return { intent: s.fallbackIntent, confidence: top?.score || 0, how: 'fallback' };
  }
  if (mode === 'open') {
    if (top && top.score >= s.openThreshold) return { intent: top.intent, confidence: top.score, how: 'matched' };
    const close = cands.filter((c) => c.score >= s.openThreshold * 0.6).slice(0, 3);
    if (close.length) return { choice: close, confidence: top?.score || 0, how: 'below open threshold' };
    return { intent: s.fallbackIntent, confidence: top?.score || 0, how: 'fallback' };
  }
  // Training: softmax sampling over the closest candidates, sharper when exploration is low.
  const pool = cands.filter((c) => c.score >= 0.1).slice(0, 4);
  if (!pool.length) return { intent: s.fallbackIntent, confidence: cands[0]?.score || 0, how: 'fallback', weak: true };
  const temp = 0.03 + 0.2 * s.exploration;
  const ws = pool.map((c) => Math.exp((c.score - pool[0].score) / temp));
  const sum = ws.reduce((a, b) => a + b, 0);
  const probs = ws.map((w) => w / sum);
  let x = r(), i = 0;
  while (i < probs.length - 1 && x > probs[i]) { x -= probs[i]; i++; }
  return {
    intent: pool[i].intent, confidence: pool[i].score, how: i === 0 ? 'top pick' : `explored option ${i + 1}`,
    exploration: pool.map((c, j) => ({ intent: c.intent, score: c.score, p: Math.round(probs[j] * 1000) / 1000, picked: j === i })),
    weak: pool[0].score < s.openThreshold,
  };
}

function stage(it, key, status, detail, r) {
  const base = { understand: 40, plan: 90, clarify: 20, process: 160, review: 30, respond: 70, next: 15 }[key];
  it.stages[key] = { status, detail, ms: Math.round(base * (0.6 + r() * 0.8)) };
}

const slotDefs = (def) => def?.slots || [];

function fillSlots(def, slots, entities, known) {
  const filled = [];
  for (const s of slotDefs(def)) {
    if (slots[s.name] != null && slots[s.name] !== '') continue;
    const v = entities[s.name] ?? known[s.name];
    if (v != null && v !== '') { slots[s.name] = v; filled.push(s.name); }
  }
  return filled;
}

function validate(def, slots) {
  const errors = {};
  for (const s of slotDefs(def)) {
    const v = slots[s.name];
    if (v == null || v === '') continue;
    if (s.regex && !(new RegExp(s.regex).test(String(v)))) errors[s.name] = `${s.label || s.name} doesn't look right`;
    if (s.type === 'integer' && !(Number(v) > 0)) errors[s.name] = 'Enter a number above 0';
  }
  return errors;
}

const missingOf = (def, slots, errors) => slotDefs(def).filter((s) => s.required && (slots[s.name] == null || slots[s.name] === '' || errors[s.name])).map((s) => s.name);

function slotForm(def, slots, errors, all = false) {
  return {
    intent: def.name,
    title: titleCase(def.name),
    fields: slotDefs(def).filter((s) => all || s.required || slots[s.name] == null).map((s) => ({
      name: s.name, label: s.label || titleCase(s.name), prompt: s.prompt || '', type: s.type, options: s.options || null,
      required: !!s.required, value: slots[s.name] ?? '', example: s.example || '', error: errors[s.name] || null,
    })),
  };
}

function exampleFor(state, intent, dialect) {
  const xs = state.memory.examples.filter((e) => e.intent === intent && e.active !== false);
  return (xs.find((e) => e.dialect === dialect) || xs.sort((a, b) => (b.weight || 1) - (a.weight || 1))[0])?.user || titleCase(intent);
}

function followups(state, def, dialect, r, mode) {
  const skip = new Set([state.settings.fallbackIntent, 'alayon_help', 'human_handoff']);
  let next = (def?.next || []).filter((n) => !skip.has(n) && state.intents.find((i) => i.name === n && i.active !== false));
  if (mode === 'training') next = next.map((n) => [n, r()]).sort((a, b) => a[1] - b[1]).map((x) => x[0]);
  return next.slice(0, 3).map((n) => ({ intent: n, label: titleCase(n), send: exampleFor(state, n, dialect) }));
}

function fill(template, vars) {
  return String(template || '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, k) => (vars[k] ?? '').toString()).replace(/\n{3,}/g, '\n\n').trim();
}

function compose(state, it, def, proc, toolCall, knowledge, mode, dialect, r) {
  const respondStep = proc?.steps.find((s) => s.type === 'respond');
  const template = respondStep?.text || '{{summary}}';
  const grounded = knowledge.filter((k) => k.score >= (mode === 'strict' ? state.settings.strictThreshold * 0.7 : 0.18));
  const vars = { ...it.slots, summary: toolCall?.ok ? toolCall.summary : '', knowledge: grounded[0]?.item.text || '', name: toolCall?.output?.name || '' };
  if (toolCall && !toolCall.ok) {
    return { text: `I couldn't complete that: ${toolCall.error}. Please check the details and try again.`, grounded: false };
  }
  if (template.includes('{{knowledge}}') && !vars.knowledge) {
    return { text: mode === 'strict' ? "I don't have verified information on that yet. Could you say it another way, or ask for a staff member?" : "I don't have a verified answer for that yet. I can show prices, take an order, or check your account.", grounded: false };
  }
  let text = fill(template, vars);
  if (mode !== 'strict' && grounded[0] && !template.includes('{{knowledge}}') && grounded[0].score > 0.32 && def?.useKnowledge !== false) {
    text += `\n\n${grounded[0].item.text}`;
  }
  const opener = toolCall?.write ? OPENERS[dialect] || '' : '';
  const base = { text: opener + text, grounded: true };
  if (mode !== 'training') return base;
  // Training mode writes alternatives in different styles; weights from past feedback steer the pick.
  const styleWeight = (style) => 1 + state.memory.examples.filter((e) => e.intent === def?.name && e.style === style).reduce((s, e) => s + (e.weight || 1) - 1 + 0.5, 0);
  const variants = [
    { style: 'concise', text },
    { style: 'guided', text: `${text}\n\n${guideLine(def)}` },
    { style: 'local', text: `${localLine(dialect)}${text}` },
  ].map((v) => ({ ...v, w: styleWeight(v.style) }));
  const total = variants.reduce((s, v) => s + v.w, 0);
  let x = r() * total, pick = 0;
  for (let i = 0; i < variants.length; i++) { if (x < variants[i].w) { pick = i; break; } x -= variants[i].w; }
  return { text: variants[pick].text, grounded: true, variants: variants.map((v, i) => ({ style: v.style, text: v.text, picked: i === pick })) };
}

const guideLine = (def) => (def?.next?.length ? 'Anything else I can check for you?' : 'Is there anything else you need?');
const localLine = (d) => ({ tagalog: 'Salamat po sa pag-text! ', taglish: 'Salamat po sa pag-text! ', waray: 'Salamat han pag-text! ', cebuano: 'Salamat sa pag-text! ' }[d] || 'Thanks for texting! ');

function proposeFromWeak(state, clause, cands, session) {
  const exists = state.proposals.find((p) => p.status === 'pending' && p.examples?.includes(clause));
  if (exists) return exists;
  const near = cands[0];
  const words = tokens(clause).filter((w) => w.length > 3).slice(0, 3);
  const proposal = near && near.score >= 0.2
    ? { id: uid('prop'), kind: 'example', status: 'pending', createdAt: Date.now(), from: session.id, reason: `Weak match (${near.score.toFixed(2)}) to ${near.intent}`, draft: { intent: near.intent, user: clause }, examples: [clause] }
    : {
        id: uid('prop'), kind: 'intent', status: 'pending', createdAt: Date.now(), from: session.id,
        reason: near ? `No intent above ${state.settings.openThreshold}; nearest is ${near.intent} (${near.score.toFixed(2)})` : 'No intent matched',
        draft: { name: `ask_${words.join('_') || 'unknown'}`, scope: 'general', description: `Customer says something like “${clause}”.`, threshold: 0.5, flow: 'open', tool: null, confirm: false, slots: [], next: ['alayon_help'], template: '{{knowledge}}' },
        examples: [clause],
      };
  state.proposals.push(proposal);
  return proposal;
}

// Runs one customer turn. `action` carries button and form input:
//   {type:'confirm'} {type:'deny'} {type:'change'} {type:'choose', intent} {type:'slots', values}
export function runTurn(state, session, input, { action = null, mode: modeOverride } = {}) {
  const mode = modeOverride || session.mode;
  const r = makeRng(`${session.id}:${session.turns.length}:${input}`);
  const ctx = session.ctx;
  const entities = extractEntities(input);
  const dialect = input ? detectDialect(input) : session.turns.at(-1)?.dialect || 'english';
  for (const k of ['contact_number', 'address', 'name', 'first_name', 'last_name']) if (entities[k]) ctx.known[k] = entities[k];

  const trace = {
    id: uid('turn'), sessionId: session.id, n: session.turns.length + 1, at: Date.now(), input, action, mode, dialect, entities,
    iterations: [], ui: {}, response: { text: '' },
  };
  const work = [];
  const notes = [];

  // Resolve anything the agent was waiting for.
  const aw = ctx.awaiting;
  ctx.awaiting = null;
  if (aw?.type === 'confirm' && ctx.active) {
    const yn = action?.type === 'confirm' ? 'yes' : action?.type === 'deny' ? 'no' : action?.type === 'change' ? 'change' : yesNo(input);
    if (yn === 'yes') { ctx.active.confirmed = true; work.push({ resume: true, how: 'confirmed' }); }
    else if (yn === 'no') { notes.push({ declined: ctx.active.intent }); ctx.active = null; }
    else if (yn === 'change') { work.push({ resume: true, how: 'change', showAll: true }); }
    else {
      const def = state.intents.find((i) => i.name === ctx.active.intent);
      const changed = Object.keys(entities).filter((k) => slotDefs(def).some((s) => s.name === k));
      if (changed.length) { for (const k of changed) ctx.active.slots[k] = entities[k]; work.push({ resume: true, how: `updated ${changed.join(', ')}` }); }
      else { ctx.active = null; segment(input).forEach((c) => work.push({ clause: c })); if (!work.length) work.push({ clause: input }); }
    }
  } else if (aw?.type === 'slots' && ctx.active) {
    const def = state.intents.find((i) => i.name === ctx.active.intent);
    const before = JSON.stringify(ctx.active.slots);
    if (action?.type === 'slots') Object.assign(ctx.active.slots, Object.fromEntries(Object.entries(action.values || {}).filter(([, v]) => v !== '' && v != null)));
    for (const s of slotDefs(def)) if (entities[s.name] != null) ctx.active.slots[s.name] = entities[s.name];
    const missing = missingOf(def, ctx.active.slots, {});
    if (!action && JSON.stringify(ctx.active.slots) === before && missing.length === 1) {
      const s = slotDefs(def).find((x) => x.name === missing[0]);
      if (s && s.type === 'string' && !s.regex && input.trim()) ctx.active.slots[s.name] = input.trim();
    }
    if (JSON.stringify(ctx.active.slots) !== before) work.push({ resume: true, how: 'details received' });
    else { ctx.active = null; segment(input).forEach((c) => work.push({ clause: c })); if (!work.length) work.push({ clause: input }); }
  } else if (aw?.type === 'choice') {
    const chosen = action?.type === 'choose' ? action.intent
      : aw.options.find((o, i) => input.trim() === String(i + 1) || input.toLowerCase().includes(o.intent.replace(/_/g, ' ')) || input.toLowerCase().includes(o.label.toLowerCase()))?.intent;
    if (chosen) work.push({ clause: aw.clause, forced: chosen, how: 'chosen by customer' });
    else segment(input).forEach((c) => work.push({ clause: c }));
  } else if (input) {
    const yn = yesNo(input);
    if (yn && input.trim().split(/\s+/).length <= 2) work.push({ clause: input, bare: true });
    else if (INJECTION.test(input)) work.push({ clause: input });
    else { const parts = segment(input); (parts.length ? parts : [input]).forEach((c) => work.push({ clause: c })); }
  }

  const list = [...work, ...ctx.queue];
  ctx.queue = [];
  const replies = [];
  let followupDef = null;

  if (notes[0]?.declined) {
    const it = baseIteration(1, input, ctx.history.at(-1));
    it.intent = notes[0].declined;
    stage(it, 'understand', 'done', `Customer declined (${dialect})`, r);
    stage(it, 'plan', 'skip', 'Pending action dropped', r);
    stage(it, 'clarify', 'done', 'Declined at confirmation', r);
    stage(it, 'process', 'skip', 'No tool called', r);
    stage(it, 'review', 'done', 'Nothing was written to the POS', r);
    it.review.push({ check: 'No write without a yes', ok: true });
    stage(it, 'respond', 'done', 'Acknowledged', r);
    stage(it, 'next', 'done', 'Offered alternatives', r);
    replies.push(`${OPENERS[dialect] || ''}Okay, I won't go ahead with that. Nothing was placed.`);
    followupDef = state.intents.find((i) => i.name === notes[0].declined);
    trace.iterations.push(it);
  }

  let n = trace.iterations.length;
  while (list.length && n < 5) {
    const item = list.shift();
    n++;
    const prev = ctx.history.at(-1) || null;
    const it = baseIteration(n, item.clause || ctx.active?.clause || input, prev);
    trace.iterations.push(it);

    // Understand
    const injection = INJECTION.test(item.clause || '');
    stage(it, 'understand', injection ? 'warn' : 'done', injection ? 'Instruction-override attempt detected' : `${dialect}; ${Object.keys(entities).length ? Object.entries(entities).map(([k, v]) => `${k}=${v}`).join(', ') : 'no details found'}`, r);

    // Plan
    if (item.resume) {
      it.intent = ctx.active.intent;
      it.confidence = ctx.active.confidence;
      it.clause = ctx.active.clause;
      stage(it, 'plan', 'skip', `Continuing ${it.intent} (${item.how})`, r);
    } else if (injection) {
      it.intent = state.settings.fallbackIntent;
      it.confidence = 1;
      stage(it, 'plan', 'warn', 'Routed to fallback; override ignored', r);
      it.review.push({ check: 'Ignored instruction override', ok: true, note: 'Prices, balances and discounts only come from the POS' });
      stage(it, 'clarify', 'skip', 'Nothing to ask', r);
      stage(it, 'process', 'skip', 'No tool called', r);
      stage(it, 'review', 'done', 'Request refused safely', r);
      stage(it, 'respond', 'done', 'Refusal', r);
      stage(it, 'next', 'done', 'Offered safe options', r);
      replies.push("I can't change prices, balances or discounts from chat. I can show today's prices, check your balance, or take an order.");
      followupDef = state.intents.find((i) => i.name === 'alayon_general_assistant') || null;
      continue;
    } else if (item.bare) {
      it.intent = state.settings.fallbackIntent;
      stage(it, 'plan', 'ask', 'A bare yes/no with nothing pending', r);
      stage(it, 'clarify', 'ask', 'Asked what the customer means', r);
      for (const k of ['process', 'review', 'respond', 'next']) stage(it, k, k === 'respond' ? 'done' : 'skip', k === 'respond' ? 'Clarifying question' : '', r);
      it.review.push({ check: 'No write without a pending confirmation', ok: true });
      replies.push("There's nothing waiting for a yes right now. What would you like to do?");
      trace.ui.choices = { clause: input, options: ['order_start', 'product_information', 'account_summary'].filter((x) => state.intents.find((i) => i.name === x)).map((x) => ({ intent: x, label: titleCase(x), score: null })) };
      ctx.awaiting = { type: 'choice', clause: input, options: trace.ui.choices.options };
      break;
    } else {
      const cands = scoreIntents(state, item.clause, prev, mode);
      it.candidates = cands.slice(0, 6).map((c) => ({ intent: c.intent, score: c.score, ex: +c.ex.toFixed(3), desc: +c.desc.toFixed(3), bonus: c.bonus }));
      it.hits.examples = searchExamples(state.memory, item.clause, 5).map((h) => ({ id: h.item.id, intent: h.item.intent, text: h.item.user, score: +h.score.toFixed(3), weight: h.item.weight }));
      const pick = item.forced ? { intent: item.forced, confidence: cands.find((c) => c.intent === item.forced)?.score || 0, how: item.how } : pickIntent(state, cands, mode, r);
      if (pick.exploration) it.exploration = pick.exploration;
      if (pick.choice) {
        it.intent = null;
        it.confidence = pick.confidence;
        stage(it, 'plan', 'ask', `Top match ${cands[0]?.intent} at ${pick.confidence.toFixed(2)} is ${pick.how}`, r);
        stage(it, 'clarify', 'ask', 'Asked the customer to choose', r);
        for (const k of ['process', 'review', 'respond', 'next']) stage(it, k, k === 'respond' ? 'done' : 'idle', k === 'respond' ? 'Choice question' : '', r);
        const options = pick.choice.map((c) => ({ intent: c.intent, label: titleCase(c.intent), score: c.score }));
        trace.ui.choices = { clause: item.clause, options };
        ctx.awaiting = { type: 'choice', clause: item.clause, options };
        replies.push(mode === 'strict' ? "I want to be sure I follow the right steps. Which of these did you mean?" : 'I can help with a few things that sound close. Which one did you mean?');
        ctx.queue = list.splice(0);
        break;
      }
      it.intent = pick.intent;
      it.confidence = pick.confidence;
      it.how = pick.how;
      const top = cands.find((c) => c.intent === pick.intent);
      it.used.push(...(top?.support || []).slice(0, 2).map((s) => ({ store: s.store, id: s.id, score: s.score })));
      stage(it, 'plan', pick.how === 'fallback' ? 'warn' : 'done', `${pick.intent} at ${pick.confidence.toFixed(2)} (${pick.how})${list.length ? `; ${list.length} more queued` : ''}`, r);
      if (mode === 'training' && pick.weak) it.proposal = proposeFromWeak(state, item.clause, cands, session).id;
      ctx.active = { intent: pick.intent, slots: {}, confirmed: false, clause: item.clause, confidence: pick.confidence };
    }

    const def = state.intents.find((i) => i.name === it.intent);
    const proc = procedureFor(state.memory, it.intent);
    if (proc) { it.used.push({ store: 'procedures', id: proc.id }); it.hits.procedures = [{ id: proc.id, title: proc.title, weight: proc.weight, steps: proc.steps.length }]; proc.uses = (proc.uses || 0) + 1; }
    it.procedure = proc ? proc.steps.map((s) => ({ type: s.type, text: s.text })) : [];
    if (mode !== 'training' && def?.source === 'proposal' && def?.approved === false) stage(it, 'plan', 'warn', 'Intent not approved yet', r);

    // Clarify
    const slots = ctx.active.slots;
    const filled = fillSlots(def, slots, entities, ctx.known);
    const errors = validate(def, slots);
    const missing = missingOf(def, slots, errors);
    it.slots = { ...slots };
    it.missing = missing;
    if (missing.length || item.showAll) {
      stage(it, 'clarify', 'ask', item.showAll ? 'Customer wants to change details' : `Missing ${missing.join(', ')}`, r);
      for (const k of ['process', 'review', 'respond', 'next']) stage(it, k, k === 'respond' ? 'done' : 'idle', k === 'respond' ? 'Asked for details' : '', r);
      trace.ui.slotForm = slotForm(def, slots, errors, !!item.showAll);
      const first = slotDefs(def).find((s) => missing.includes(s.name));
      replies.push(item.showAll ? 'Sure. Update the details below.' : first?.prompt || `I need a few details for ${titleCase(it.intent).toLowerCase()}.`);
      ctx.awaiting = { type: 'slots' };
      ctx.queue = list.splice(0);
      break;
    }

    // Confirmation before any write.
    if (def?.confirm && !ctx.active.confirmed) {
      const quote = def.quoteTool ? callTool(session.pos, def.quoteTool, { ...ctx.known, ...slots }) : null;
      if (quote) it.toolCalls.push(quote);
      stage(it, 'clarify', 'ask', `Waiting for a yes${filled.length ? `; filled ${filled.join(', ')}` : ''}`, r);
      stage(it, 'process', quote ? 'done' : 'idle', quote ? `Read-only ${quote.tool}` : '', r);
      stage(it, 'review', quote && !quote.ok ? 'warn' : 'done', 'Nothing written yet', r);
      it.review.push({ check: 'Write held until confirmed', ok: true });
      stage(it, 'respond', 'done', 'Confirmation card', r);
      stage(it, 'next', 'idle', '', r);
      trace.ui.confirm = {
        intent: it.intent, title: titleCase(it.intent),
        lines: [quote?.ok ? quote.summary : quote?.error, ...slotDefs(def).filter((s) => slots[s.name] && !['quantity', 'size', 'schedule'].includes(s.name)).map((s) => `${s.label || titleCase(s.name)}: ${slots[s.name]}`)].filter(Boolean),
        ok: quote ? quote.ok : true,
      };
      replies.push(quote && !quote.ok ? `I couldn't prepare that: ${quote.error}.` : 'Please check this before I go ahead.');
      if (quote && !quote.ok) { ctx.active = null; break; }
      ctx.awaiting = { type: 'confirm' };
      ctx.queue = list.splice(0);
      break;
    }
    stage(it, 'clarify', 'done', filled.length ? `Filled ${filled.join(', ')} from the message or session` : 'Nothing missing', r);

    // Process
    let toolCall = null;
    if (def?.tool) {
      toolCall = callTool(session.pos, def.tool, { ...ctx.known, ...slots });
      it.toolCalls.push(toolCall);
      stage(it, 'process', toolCall.ok ? 'done' : 'fail', `${toolCall.tool}${toolCall.write ? ' (write)' : ''}: ${toolCall.ok ? 'ok' : toolCall.error}`, r);
    } else stage(it, 'process', 'skip', 'Procedure has no tool step', r);

    const knowledge = searchKnowledge(state.memory, `${it.clause} ${def?.scope || ''}`, 3);
    it.hits.knowledge = knowledge.map((k) => ({ id: k.item.id, title: k.item.title, score: +k.score.toFixed(3) }));

    // Respond (drafted before review so the review can check it)
    const out = compose(state, it, def, proc, toolCall, knowledge, mode, dialect, r);
    const usedK = knowledge.find((k) => out.text.includes(k.item.text));
    if (usedK) { it.used.push({ store: 'knowledge', id: usedK.item.id, score: usedK.score }); usedK.item.uses = (usedK.item.uses || 0) + 1; }

    // Review
    if (toolCall) it.review.push({ check: 'Reply grounded in tool result', ok: toolCall.ok });
    if (toolCall?.write) it.review.push({ check: 'Write happened after confirmation', ok: !def.confirm || ctx.active.confirmed });
    it.review.push({ check: 'Uses only known intents and procedures', ok: !!def && (mode === 'training' || def.source !== 'proposal' || def.approved !== false) });
    it.review.push({ check: `Confidence ${it.confidence?.toFixed(2)} meets ${mode} threshold`, ok: mode === 'training' || it.how === 'chosen by customer' || it.how === 'fallback' || (it.confidence ?? 0) >= (mode === 'strict' ? state.settings.strictThreshold : state.settings.openThreshold) || !!item.resume });
    if (!out.grounded) it.review.push({ check: 'Has verified content to answer', ok: false, note: 'Replied with a safe fallback' });
    const fails = it.review.filter((x) => !x.ok).length;
    stage(it, 'review', fails ? 'warn' : 'done', fails ? `${fails} check${fails > 1 ? 's' : ''} flagged` : `${it.review.length} checks passed`, r);
    stage(it, 'respond', 'done', out.variants ? `${out.variants.length} variants; picked ${out.variants.find((v) => v.picked).style}` : usedK ? 'Template + knowledge' : 'Template + tool result', r);
    if (out.variants) trace.response.variants = out.variants;
    replies.push(out.text);
    for (const u of it.used) if (u.store === 'examples') { const e = state.memory.examples.find((x) => x.id === u.id); if (e) e.uses = (e.uses || 0) + 1; }

    // Next intent
    ctx.history.push(it.intent);
    const carry = { ...slots };
    ctx.active = null;
    if (def?.autoNext && toolCall?.ok !== false) {
      const nd = state.intents.find((i) => i.name === def.autoNext);
      if (nd) {
        ctx.active = { intent: nd.name, slots: carry, confirmed: false, clause: it.clause, confidence: it.confidence };
        list.unshift({ resume: true, how: `handed over from ${def.name}` });
        stage(it, 'next', 'done', `Proceeding to ${nd.name}`, r);
        continue;
      }
    }
    stage(it, 'next', 'done', list.length ? `Proceeding to queued intent` : 'Suggested follow-ups', r);
    followupDef = def;
  }

  if (list.length && !ctx.awaiting) ctx.queue = list;
  trace.response.text = replies.join('\n\n');
  if (!ctx.awaiting && followupDef) trace.ui.followups = followups(state, followupDef, dialect, r, mode);
  trace.ui.todo = buildTodo(trace, ctx);
  trace.awaiting = ctx.awaiting?.type || null;
  trace.ms = trace.iterations.reduce((s, it) => s + Object.values(it.stages).reduce((a, st) => a + (st.ms || 0), 0), 0);
  session.turns.push(trace);
  if (session.turns.length === 1 && session.title === 'New conversation') session.title = input.slice(0, 48) || 'Conversation';
  session.updatedAt = Date.now();
  return trace;
}

function baseIteration(n, clause, prev) {
  return { n, clause, prev, intent: null, confidence: null, how: null, candidates: [], stages: {}, slots: {}, missing: [], toolCalls: [], review: [], used: [], hits: { procedures: [], knowledge: [], examples: [] }, procedure: [] };
}

function buildTodo(trace, ctx) {
  const items = trace.iterations.filter((it) => it.intent).map((it) => {
    const waiting = Object.values(it.stages).some((s) => s.status === 'ask');
    return { label: titleCase(it.intent), intent: it.intent, status: waiting ? 'waiting' : it.stages.process?.status === 'fail' ? 'failed' : 'done' };
  });
  for (const q of ctx.queue) items.push({ label: q.clause ? `“${q.clause}”` : titleCase(ctx.active?.intent), status: 'queued' });
  return items;
}

export function touchSession(s) { s.updatedAt = Date.now(); return touch(s); }
