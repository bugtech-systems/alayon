// src/evals/simulate.js
// Goal simulations: a store's own scenario played through the live agent in each AI mode,
// with a persona answering the agent's questions, until the goal is reached or the run stops.
//
// A scenario (ai_scenarios row, or posted inline):
//   { title, persona_id? | persona?, turns: [ "text" | { user, expect?, soft? } ],
//     goal: { reach_intent?, reach_awaiting?: 'confirmation', with_slots?: { slot: value },
//             tool?, reply_includes?: [..], max_turns? },
//     modes: ['strict', 'open', 'training'] }
// A persona: { label, contact_number?, answers: { slot: value } }.
//
// The scripted turns go first. After them, when the agent asks for details, the persona
// answers from `answers` ("slot: value" lines, the same text a customer could type). The
// run stops when the goal is reached, when the agent asks for a yes/no confirmation (a yes
// is never sent, so nothing is written to the POS), when the persona has no answer, or at
// max_turns. Each mode runs on its own fresh session on channel 'simulation', which live
// reports leave out unless asked for.
import crypto from 'node:crypto';
import { q, one, nowMs, withTenant, currentTenant } from '../db.js';
import { runTurn } from '../langchain/turn.js';
import { checkTurn } from './scenarios.js';
import { getCatalog, matchProducts } from '../pos/data.js';
import { log } from '../logger.js';

export const MODES = {
  strict: { train_mode: 'off', strict_grounding: true, observe_learning: false, temperature: 0 },
  open: { train_mode: 'off', observe_learning: false },
  // Training explores, but a simulation never records proposals.
  training: { train_mode: 'free', observe_learning: false, temperature: 0.7 },
};
export const MAX_TURNS = 12;

let turnFn = runTurn;
/** Tests only: replace the turn engine. */
export function setSimulationTurn(fn) { turnFn = fn || runTurn; }

const norm = (v) => String(v ?? '').trim().toLowerCase();
const same = (a, b) => (Number.isFinite(Number(a)) && Number.isFinite(Number(b)) && String(a).trim() !== '' ? Number(a) === Number(b) : norm(a) === norm(b));

function manilaDate(offsetDays = 0) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(Date.now() + offsetDays * 86_400_000));
}

/** The scripted turns as [{ user, expect, soft }]. */
export function scriptOf(turns) {
  return (Array.isArray(turns) ? turns : [])
    .map((t) => (typeof t === 'string' ? { user: t } : t && typeof t === 'object' ? t : null))
    .filter((t) => t && String(t.user || '').trim())
    .map((t) => ({ user: String(t.user).trim(), expect: t.expect || null, soft: t.soft || null }));
}

/** "slot: value" lines for the slots the agent asked for that the persona can answer. */
export function personaAnswer(requested, answers = {}) {
  const known = Object.fromEntries(Object.entries(answers || {}).map(([k, v]) => [norm(k), v]));
  const lines = [];
  const missing = [];
  for (const slot of requested || []) {
    const v = known[norm(slot)];
    if (v == null || v === '') missing.push(slot);
    else lines.push(`${slot}: ${v}`);
  }
  return { text: lines.join('\n'), missing };
}

/**
 * Whether a turn reached the goal: { reached, why, slots } where slots lists each
 * with_slots check. `state` is { intent, awaiting, slots, pending_action, reply }.
 */
export function goalReached(goal = {}, state = {}) {
  const slotChecks = Object.entries(goal.with_slots || {}).map(([k, want]) => {
    const got = state.slots?.[k] ?? state.pending_action?.args?.[k];
    return { slot: k, want, got: got ?? null, ok: got != null && same(got, want) };
  });
  const slotsOk = slotChecks.every((c) => c.ok);
  const intentOk = !goal.reach_intent || state.intent === goal.reach_intent
    || state.pending_action?.intent === goal.reach_intent;
  const toolOk = !goal.tool || state.pending_action?.tool === goal.tool
    || (state.tools || []).some((t) => t.tool === goal.tool && t.ok);
  const replyOk = (goal.reply_includes || []).every((n) => norm(state.reply).includes(norm(n)));
  if (goal.reach_awaiting === 'confirmation') {
    const at = state.awaiting === 'confirmation';
    return { reached: at && intentOk && slotsOk && toolOk && replyOk, why: at ? 'asked to confirm' : null, slots: slotChecks };
  }
  if (goal.reach_intent) {
    // An intent goal is reached once the agent is on it with nothing left to ask.
    const done = intentOk && slotsOk && toolOk && replyOk && state.awaiting !== 'slot';
    return { reached: done, why: done ? `reached ${goal.reach_intent}` : null, slots: slotChecks };
  }
  return { reached: false, why: null, slots: slotChecks };
}

/**
 * Play one scenario in one mode for the current tenant. Never sends a yes to a confirmation.
 * @returns {Promise<object>} { mode, status: 'reached'|'missed'|'error', reason, turns, path, clarifications, fallbacks, ms, session_id, checks }
 */
/** The prices templates refer to ({{price.slim}} and so on), read from the POS catalog as the live runner does. */
async function priceFacts() {
  const catalog = await getCatalog().catch(() => ({ products: [] }));
  const sellable = (catalog.products || []).filter((p) => !p.is_deposit && !p.sold_out);
  const priceOf = (words) => matchProducts(sellable.filter((p) => /refill/i.test(`${p.name} ${p.category || ''}`)), words)[0]?.price_php;
  return { slim: priceOf('slim'), round: priceOf('round'), any: [...sellable].sort((a, b) => a.price_cents - b.price_cents)[0]?.price_php };
}

export async function simulateOne(sc, mode, { persona = null, runId = null } = {}) {
  const overrides = MODES[mode];
  if (!overrides) return { mode, status: 'error', reason: `unknown mode ${mode}`, turns: [] };
  const goal = sc.goal || {};
  const maxTurns = Math.min(Math.max(Number(goal.max_turns) || 8, 1), MAX_TURNS);
  const script = scriptOf(sc.turns);
  const facts = { date: { today: manilaDate(0), tomorrow: manilaDate(1) }, captured: {}, customer: {}, price: await priceFacts() };
  const t0 = Date.now();
  const sessionId = `sess_sim_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const contact = persona?.contact_number || null;
  const now = nowMs();
  await q(
    `INSERT INTO ai_sessions (id, contact_number, dialect, slots, flow_state, recent_replies, turn_count,
                              last_active_at, metadata, created_at, updated_at, tags)
     VALUES ($1, $2, 'taglish', '{}'::jsonb, '{}'::jsonb, '{}'::text[], 0, $3, $4::jsonb, $3, $3, ARRAY['simulation'])`,
    [sessionId, contact, now, JSON.stringify({ simulation_run_id: runId, scenario_id: sc.id || null, scenario_title: sc.title || null, mode })]);

  const out = { mode, status: 'missed', reason: null, session_id: sessionId, turns: [], path: [], clarifications: 0, fallbacks: 0, ms: 0, checks: [], goal_check: null };
  // The next message to send, and the scripted step it comes from (null for a persona answer).
  let next = script[0] ? { text: script[0].user, step: script[0] } : null;
  let scriptAt = 0;
  for (let n = 1; n <= maxTurns && next; n += 1) {
    const { step } = next;
    const nextText = next.text;
    const ts = Date.now();
    let r;
    try {
      // eslint-disable-next-line no-await-in-loop
      r = await turnFn({ channel: 'simulation', sessionId, contactNumber: contact, text: nextText, overrides, returnTrace: false });
    } catch (e) {
      r = { ok: false, error: e.message, reply: '' };
    }
    const loop = r?.outbound?.meta?.loop || {};
    const tools = loop.tools || (r?.tool_runs || []).map((x) => ({ tool: x.tool, ok: x.ok !== false, write: Boolean(x.write) }));
    const turn = {
      n, by: step ? 'script' : 'persona', user: nextText,
      reply: r?.reply || r?.draft_reply || '',
      intent: r?.intent || null, stage: r?.stage || null, awaiting: r?.awaiting || null,
      confidence: r?.confidence ?? null, tools, ms: Date.now() - ts,
      requested: loop.outcome?.requested_slots || [], message_id: r?.outbound?.id || null,
      language: loop.language || null,
      error: r?.ok === false ? (r.error || 'turn failed') : null,
    };
    if (step) {
      turn.checks = [...checkTurn(step.expect || {}, turn, facts, 'hard'), ...checkTurn(step.soft || {}, turn, facts, 'soft')];
      out.checks.push(...turn.checks.map((c) => ({ ...c, turn: n })));
      scriptAt += 1;
    }
    out.turns.push(turn);
    out.path.push(turn.intent);
    if (turn.awaiting === 'slot' || turn.stage === 'ask') out.clarifications += 1;
    if (turn.stage === 'fallback' || /fallback/.test(turn.intent || '')) out.fallbacks += 1;

    if (turn.error) { out.status = 'error'; out.reason = turn.error; break; }
    if (tools.some((t) => t.write && t.ok)) { out.status = 'missed'; out.reason = 'the agent wrote to the POS during a simulation'; break; }

    const state = { intent: turn.intent, awaiting: turn.awaiting, slots: r?.slots || r?.session?.slots || {}, pending_action: r?.session?.pending_action || null, reply: turn.reply, tools };
    const g = goalReached(goal, state);
    out.goal_check = g;
    if (g.reached) { out.status = 'reached'; out.reason = g.why; break; }
    if (turn.awaiting === 'confirmation') {
      out.reason = 'asked to confirm before the goal was met (no yes is sent in a simulation)';
      break;
    }

    // Next message: the rest of the script, then the persona's answers.
    if (scriptAt < script.length) { next = { text: script[scriptAt].user, step: script[scriptAt] }; continue; }
    if (turn.requested.length) {
      const a = personaAnswer(turn.requested, persona?.answers);
      if (!a.text) { out.reason = `the persona has no answer for ${a.missing.join(', ')}`; break; }
      next = { text: a.text, step: null };
      continue;
    }
    out.reason = 'the conversation ended before the goal';
    next = null;
  }
  if (out.status === 'missed' && !out.reason) out.reason = `not reached in ${maxTurns} turns`;
  if (out.status === 'reached' && out.checks.some((c) => !c.pass && c.severity === 'hard')) {
    out.status = 'missed';
    out.reason = 'goal reached, but a scripted check failed';
  }
  out.ms = Date.now() - t0;
  return out;
}

export function summarizeSimulation(results) {
  const byMode = {};
  for (const r of results) {
    const m = (byMode[r.mode] ||= { runs: 0, reached: 0, turns: 0, clarifications: 0, fallbacks: 0, ms: 0 });
    m.runs += 1;
    if (r.status === 'reached') m.reached += 1;
    m.turns += r.turns?.length || 0;
    m.clarifications += r.clarifications || 0;
    m.fallbacks += r.fallbacks || 0;
    m.ms += r.ms || 0;
  }
  return { runs: results.length, reached: results.filter((r) => r.status === 'reached').length, by_mode: byMode };
}

async function personaFor(sc) {
  if (sc.persona && typeof sc.persona === 'object') return sc.persona;
  if (!sc.persona_id) return null;
  return one(`SELECT id, label, contact_number, answers FROM ai_personas WHERE id = $1 AND deleted_at IS NULL`, [sc.persona_id]);
}

/**
 * Run scenarios × modes in the background, stored as an ai_eval_runs row of kind 'simulation'.
 * Returns { runId } at once.
 */
export async function startSimulation({ scenarios, modes = Object.keys(MODES), label = null, actor = null, background = true }) {
  const tenantId = currentTenant();
  const list = (scenarios || []).filter(Boolean);
  if (!list.length) throw new Error('no scenarios to simulate');
  const picked = modes.filter((m) => MODES[m]);
  if (!picked.length) throw new Error('pick at least one mode: strict, open or training');
  const running = await one(`SELECT id FROM ai_eval_runs WHERE status = 'running' AND kind = 'simulation' AND started_at > $1`, [Date.now() - 3_600_000]);
  if (running) throw Object.assign(new Error(`a simulation is already running (${running.id})`), { status: 409 });

  const runId = `sim_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const now = nowMs();
  const plan = list.flatMap((sc) => (sc.modes?.length ? picked.filter((m) => sc.modes.includes(m)) : picked).map((mode) => ({ sc, mode })));
  await q(`INSERT INTO ai_eval_runs (id, kind, status, label, created_by, options, summary, results, started_at, created_at, updated_at)
           VALUES ($1, 'simulation', 'running', $2, $3, $4::jsonb, $5::jsonb, '[]'::jsonb, $6, $6, $6)`,
  [runId, label, actor, JSON.stringify({ modes: picked, scenarios: list.map((s) => ({ id: s.id || null, title: s.title })) }),
    JSON.stringify({ runs: 0, of: plan.length }), now]);

  const work = () => withTenant(tenantId, async () => {
    const results = [];
    try {
      for (const { sc, mode } of plan) {
        // eslint-disable-next-line no-await-in-loop
        const persona = await personaFor(sc);
        // eslint-disable-next-line no-await-in-loop
        const r = await simulateOne(sc, mode, { persona, runId }).catch((e) => ({ mode, status: 'error', reason: e.message, turns: [] }));
        results.push({ scenario_id: sc.id || null, title: sc.title, goal: sc.goal || {}, persona: persona?.label || null, ...r });
        // eslint-disable-next-line no-await-in-loop
        await q(`UPDATE ai_eval_runs SET results = $2::jsonb, summary = $3::jsonb, updated_at = $4 WHERE id = $1`,
          [runId, JSON.stringify(results), JSON.stringify({ ...summarizeSimulation(results), of: plan.length }), nowMs()]);
      }
      const summary = { ...summarizeSimulation(results), of: plan.length };
      await q(`UPDATE ai_eval_runs SET status = $2, summary = $3::jsonb, finished_at = $4, updated_at = $4 WHERE id = $1`,
        [runId, results.every((r) => r.status === 'reached') ? 'passed' : 'failed', JSON.stringify(summary), nowMs()]);
      return { runId, summary, results };
    } catch (e) {
      await q(`UPDATE ai_eval_runs SET status = 'error', error = $2, finished_at = $3, updated_at = $3 WHERE id = $1`,
        [runId, String(e.message).slice(0, 500), nowMs()]).catch(() => {});
      throw e;
    }
  });
  if (background) {
    work().catch((e) => log.warn('[simulate] run failed', runId, e.message));
    return { runId, runs: plan.length };
  }
  return work();
}

/**
 * A file scenario as a store scenario: its turns, and a goal read from its last expectations
 * (a confirmation wait becomes reach_awaiting; otherwise the last expected intent).
 */
export function scenarioFromTemplate(t) {
  const turns = (t.turns || []).map((x) => ({ user: x.user, ...(x.expect ? { expect: x.expect } : {}) }))
    // Turns that answer a confirmation would write in a simulation; the goal stops before them.
    .filter((x) => !/^(oo|opo|yes|sige|tuloy)\b/i.test(String(x.user).trim()));
  const expects = (t.turns || []).map((x) => x.expect || {});
  const confirm = expects.find((e) => e.awaiting === 'confirmation' || (Array.isArray(e.awaiting) && e.awaiting.includes('confirmation')));
  // A template's intent may be a hard check (expect) or a soft one, and may list several;
  // the first one listed is the one aimed for.
  const first = (v) => (Array.isArray(v) ? v[0] : v) || null;
  const lastIntent = [...(t.turns || [])].reverse().map((x) => first(x.expect?.intent) || first(x.soft?.intent)).find(Boolean) || null;
  const goal = confirm
    ? { reach_awaiting: 'confirmation', ...(confirm.intent ? { reach_intent: Array.isArray(confirm.intent) ? confirm.intent[0] : confirm.intent } : {}), max_turns: 8 }
    : { reach_intent: lastIntent, max_turns: 8 };
  return { title: t.title, category: t.category || 'custom', description: t.description || null, turns, goal, template_id: t.id };
}
