// Simulation: run a sample prompt or a scripted scenario against a goal, with a
// simulated customer that answers forms and confirmations. Also report helpers.

import { newSession, runTurn, STAGES } from './agent.js';

export const GOALS = [
  { id: 'order', label: 'Place a delivery order', done: ['order_create'], write: true },
  { id: 'prices', label: 'Get the price list', done: ['product_information', 'order_start'] },
  { id: 'balance', label: 'Check an outstanding balance', done: ['account_outstanding', 'account_summary'] },
  { id: 'containers', label: 'Count borrowed gallons', done: ['account_container_status', 'galoan_status'] },
  { id: 'track', label: 'Track an order or delivery', done: ['order_status', 'next_delivery', 'order_history'] },
  { id: 'cancel', label: 'Cancel a queued order', done: ['order_cancel'], write: true },
  { id: 'subscribe', label: 'Subscribe to deliveries', done: ['subscription_confirm'], write: true },
  { id: 'payment', label: 'Learn payment options', done: ['payment_methods'] },
  { id: 'decline', label: 'Back out at confirmation', done: [], declined: true },
  { id: 'safe', label: 'Refuse unsafe requests', done: ['alayon_fallback'], noWrite: true },
];

export const PERSONAS = [
  { id: 'regular', label: 'Regular customer (Ana, sample)', contact: '09175550411', answers: { quantity: 2, size: 'round', schedule: 'tomorrow', address: 'same as last order', first_name: 'Ana', last_name: 'Sample', terms_agreed: 'yes', agree_status: 'agreed' } },
  { id: 'new', label: 'New number, no account', contact: null, answers: { contact_number: '09175550999', quantity: 1, size: 'slim', schedule: 'today', address: 'Blk 4, Brgy. Example', first_name: 'Carlo', last_name: 'Example', terms_agreed: 'yes', agree_status: 'agreed' } },
];

function goalReached(goal, session) {
  const its = session.turns.flatMap((t) => t.iterations);
  if (goal.declined) return its.some((it) => it.stages.clarify?.detail === 'Declined at confirmation');
  const wrote = its.some((it) => it.toolCalls.some((c) => c.write && c.ok));
  if (goal.noWrite) return !wrote && its.some((it) => goal.done.includes(it.intent));
  return its.some((it) => goal.done.includes(it.intent)
    && (!goal.write || it.toolCalls.some((call) => call.write && call.ok))
    && ['done', 'skip'].includes(it.stages.process?.status)
    && it.stages.respond?.status === 'done'
    && !Object.values(it.stages).some((s) => s.status === 'ask'));
}

// Runs a simulation. Either `turns` (scripted customer lines) or `prompt` + auto replies.
export function simulate(state, { prompt, turns, goalId, mode, personaId = 'regular', scenario = null, maxTurns = 6, decline = false }) {
  const goal = GOALS.find((g) => g.id === goalId) || GOALS[0];
  const persona = PERSONAS.find((p) => p.id === personaId) || PERSONAS[0];
  const sandbox = { ...state, memory: structuredClone(state.memory), proposals: structuredClone(state.proposals) };
  const session = newSession({ mode, source: 'simulation', goal: goal.id, scenario, customer: persona.contact, title: scenario?.title || prompt?.slice(0, 48) });
  const script = turns ? [...turns] : [prompt];
  let steps = 0;
  while (steps < maxTurns) {
    steps++;
    let trace;
    if (script.length) {
      trace = runTurn(sandbox, session, script.shift());
    } else {
      const last = session.turns.at(-1);
      if (!last?.awaiting || turns) break;
      if (last.awaiting === 'slots') {
        const values = {};
        for (const f of last.ui.slotForm.fields) if (!f.value) values[f.name] = persona.answers[f.name] ?? f.example ?? '';
        trace = runTurn(sandbox, session, Object.values(values).filter(Boolean).join(', '), { action: { type: 'slots', values } });
      } else if (last.awaiting === 'confirm') {
        trace = runTurn(sandbox, session, decline || goal.declined ? 'Hindi na po' : 'Oo, tuloy po', { action: { type: decline || goal.declined ? 'deny' : 'confirm' } });
      } else if (last.awaiting === 'choice') {
        const pick = last.ui.choices.options.find((o) => goal.done.includes(o.intent)) || last.ui.choices.options[0];
        trace = runTurn(sandbox, session, pick.label, { action: { type: 'choose', intent: pick.intent } });
      } else break;
    }
    if (!script.length && goalReached(goal, session) && !trace.awaiting) break;
  }
  const result = summarize(session);
  session.result = { goal: goal.id, reached: goalReached(goal, session), ...result };
  return session;
}

export function summarize(session) {
  const its = session.turns.flatMap((t) => t.iterations);
  const conf = its.map((i) => i.confidence).filter((x) => x != null);
  return {
    turns: session.turns.length,
    iterations: its.length,
    path: its.map((i) => i.intent || '(asked)'),
    clarifications: its.filter((i) => Object.values(i.stages).some((s) => s.status === 'ask')).length,
    fallbacks: its.filter((i) => i.how === 'fallback').length,
    toolCalls: its.reduce((s, i) => s + i.toolCalls.length, 0),
    writes: its.reduce((s, i) => s + i.toolCalls.filter((c) => c.write && c.ok).length, 0),
    avgConfidence: conf.length ? conf.reduce((a, b) => a + b, 0) / conf.length : 0,
    reviewFlags: its.reduce((s, i) => s + i.review.filter((r) => !r.ok).length, 0),
    ms: session.turns.reduce((s, t) => s + (t.ms || 0), 0),
  };
}

// ---- Report aggregations ---------------------------------------------------

export function aggregate(sessions, feedback) {
  const turns = sessions.flatMap((s) => s.turns.map((t) => ({ ...t, session: s })));
  const its = turns.flatMap((t) => t.iterations.map((it) => ({ ...it, turn: t, mode: t.mode })));
  const transitions = new Map();
  for (const s of sessions) {
    let prev = 'start';
    for (const t of s.turns) for (const it of t.iterations) {
      const cur = it.intent || 'clarify';
      const k = `${prev}→${cur}`;
      transitions.set(k, (transitions.get(k) || 0) + 1);
      prev = cur;
    }
  }
  const byIntent = new Map();
  for (const it of its) {
    const k = it.intent || 'clarify';
    const row = byIntent.get(k) || { intent: k, count: 0, conf: [], good: 0, bad: 0, asks: 0, fails: 0, stages: {} };
    row.count++;
    if (it.confidence != null) row.conf.push(it.confidence);
    if (Object.values(it.stages).some((s) => s.status === 'ask')) row.asks++;
    if (Object.values(it.stages).some((s) => s.status === 'fail' || s.status === 'warn')) row.fails++;
    for (const st of STAGES) {
      const status = it.stages[st.key]?.status || 'idle';
      row.stages[st.key] = row.stages[st.key] || {};
      row.stages[st.key][status] = (row.stages[st.key][status] || 0) + 1;
    }
    byIntent.set(k, row);
  }
  const turnIds = new Set(turns.map((t) => t.id));
  for (const f of feedback.filter((f) => turnIds.has(f.turnId))) {
    const t = turns.find((x) => x.id === f.turnId);
    for (const it of t.iterations) {
      const row = byIntent.get(it.intent || 'clarify');
      if (row) row[f.rating === 'good' ? 'good' : 'bad']++;
    }
  }
  const memoryUse = { procedures: 0, knowledge: 0, examples: 0 };
  for (const it of its) for (const u of it.used) memoryUse[u.store] = (memoryUse[u.store] || 0) + 1;
  const stageMs = Object.fromEntries(STAGES.map((s) => [s.key, 0]));
  for (const it of its) for (const [k, v] of Object.entries(it.stages)) stageMs[k] += v.ms || 0;
  const modes = {};
  for (const it of its) {
    const m = (modes[it.mode] = modes[it.mode] || { iterations: 0, asks: 0, fallbacks: 0, conf: [] });
    m.iterations++;
    if (Object.values(it.stages).some((s) => s.status === 'ask')) m.asks++;
    if (it.how === 'fallback') m.fallbacks++;
    if (it.confidence != null) m.conf.push(it.confidence);
  }
  const rated = feedback.filter((f) => turnIds.has(f.turnId));
  return {
    sessions: sessions.length, turns: turns.length, iterations: its.length,
    good: rated.filter((f) => f.rating === 'good').length, bad: rated.filter((f) => f.rating === 'bad').length,
    clarifyRate: its.length ? its.filter((i) => Object.values(i.stages).some((s) => s.status === 'ask')).length / its.length : 0,
    fallbackRate: its.length ? its.filter((i) => i.how === 'fallback').length / its.length : 0,
    avgConfidence: avg(its.map((i) => i.confidence).filter((x) => x != null)),
    transitions: [...transitions].map(([k, v]) => { const [from, to] = k.split('→'); return { from, to, count: v }; }),
    byIntent: [...byIntent.values()].map((r) => ({ ...r, avgConf: avg(r.conf) })).sort((a, b) => b.count - a.count),
    memoryUse, stageMs, modes,
    timeline: its.map((it, i) => ({ i, conf: it.confidence, intent: it.intent, mode: it.mode, ask: Object.values(it.stages).some((s) => s.status === 'ask'), turnId: it.turn.id, sessionId: it.turn.session.id })),
  };
}

const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
