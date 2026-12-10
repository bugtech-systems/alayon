// src/evals/simulate.js
// Review › Simulate: replay customer messages through the live agent in each AI mode, on
// fresh sessions, and compare what the agent does now with what it did before.
//
// A replay is an ordered list of customer messages, each with an optional expected intent:
//   - from a real session: its inbound messages, expecting the intent the agent picked then
//     (scriptFromSession), so a run shows which turns now go differently;
//   - or typed by a reviewer ("what if a customer says…").
//
// Each mode plays the whole list on its own fresh session on channel 'simulation' (live
// reports leave these out). A simulation never answers a confirmation: the run stops when the
// agent asks for a yes, so nothing is written to the POS.
import crypto from 'node:crypto';
import { q, one, nowMs, withTenant, currentTenant } from '../db.js';
import { runTurn } from '../langchain/turn.js';
import { log } from '../logger.js';
import { turnFacts } from '../turns/turnRecord.js';

export const MODES = {
  strict: { train_mode: 'off', strict_grounding: true, observe_learning: false, temperature: 0 },
  open: { train_mode: 'off', observe_learning: false },
  // Training explores, but a simulation never records proposals.
  training: { train_mode: 'free', observe_learning: false, temperature: 0.7 },
};
export const MAX_MESSAGES = 20;
export const MAX_REPLAYS = 10;

let turnFn = runTurn;
/** Tests only: replace the turn engine. */
export function setSimulationTurn(fn) { turnFn = fn || runTurn; }

/** Messages as [{ text, expect_intent }], blanks dropped, capped at MAX_MESSAGES. */
export function scriptOf(messages) {
  return (Array.isArray(messages) ? messages : [])
    .map((m) => (typeof m === 'string' ? { text: m } : m && typeof m === 'object' ? m : null))
    .filter((m) => m && String(m.text || '').trim())
    .slice(0, MAX_MESSAGES)
    .map((m) => ({ text: String(m.text).trim(), expect_intent: m.expect_intent ? String(m.expect_intent).trim() : null }));
}

/**
 * A session's customer messages with the intent the agent answered each one with (the
 * reply's intent; replies point at the message they answer through parent_id).
 * Simulated sessions can be replayed too. Returns null when the session is not in this store.
 */
export async function scriptFromSession(sessionId) {
  const session = await one(`SELECT id FROM ai_sessions WHERE id = $1 AND deleted_at IS NULL`, [sessionId]);
  if (!session) return null;
  const rows = await q(
    `SELECT id, direction, message, intent, parent_id FROM ai_messages
      WHERE session_id = $1 AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 400`, [sessionId]);
  const replyIntent = new Map();
  for (const r of rows) if (r.direction === 'out' && r.parent_id && r.intent && !replyIntent.has(r.parent_id)) replyIntent.set(r.parent_id, r.intent);
  return scriptOf(rows.filter((r) => r.direction === 'in').map((r) => ({ text: r.message, expect_intent: replyIntent.get(r.id) || null })));
}

/**
 * Play one replay in one mode for the current tenant.
 * @returns {Promise<object>} { mode, status: 'done'|'stopped'|'error', reason, session_id, turns, ms }
 */
export async function replayOne(script, mode, { runId = null, title = null } = {}) {
  const overrides = MODES[mode];
  if (!overrides) return { mode, status: 'error', reason: `unknown mode ${mode}`, turns: [] };
  const t0 = Date.now();
  const sessionId = `sess_sim_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const now = nowMs();
  await q(
    `INSERT INTO ai_sessions (id, dialect, slots, flow_state, recent_replies, turn_count,
                              last_active_at, metadata, created_at, updated_at, tags)
     VALUES ($1, 'taglish', '{}'::jsonb, '{}'::jsonb, '{}'::text[], 0, $2, $3::jsonb, $2, $2, ARRAY['simulation'])`,
    [sessionId, now, JSON.stringify({ simulation_run_id: runId, replay_title: title, mode })]);

  const out = { mode, status: 'done', reason: null, session_id: sessionId, turns: [], ms: 0 };
  for (const [i, step] of script.entries()) {
    const ts = Date.now();
    let r;
    try {
      // eslint-disable-next-line no-await-in-loop
      r = await turnFn({ channel: 'simulation', sessionId, text: step.text, overrides, returnTrace: false });
    } catch (e) {
      r = { ok: false, error: e.message, reply: '' };
    }
    const facts = turnFacts(r?.outbound?.meta);
    const tools = facts.hasRecord ? facts.tools : (r?.tool_runs || []).map((x) => ({ tool: x.tool, ok: x.ok !== false, write: Boolean(x.write) }));
    const turn = {
      n: i + 1, user: step.text,
      reply: r?.reply || r?.draft_reply || '',
      intent: r?.intent || null, expect_intent: step.expect_intent,
      matched: step.expect_intent ? (r?.intent || null) === step.expect_intent : null,
      stage: r?.stage || null, awaiting: r?.awaiting || null,
      confidence: r?.confidence ?? null, tools, ms: Date.now() - ts,
      message_id: r?.outbound?.id || null,
      error: r?.ok === false ? (r.error || 'turn failed') : null,
    };
    out.turns.push(turn);
    if (turn.error) { out.status = 'error'; out.reason = turn.error; break; }
    if (tools.some((t) => t.write && t.ok)) { out.status = 'error'; out.reason = 'the agent wrote to the POS during a simulation'; break; }
    if (turn.awaiting === 'confirmation') {
      if (i < script.length - 1) { out.status = 'stopped'; out.reason = `stopped at the confirmation question (turn ${turn.n}); a simulation never answers it`; }
      break;
    }
  }
  out.ms = Date.now() - t0;
  return out;
}

/** Per mode: turns, intents checked and matched, fallbacks, questions asked, median turn time. */
export function summarizeSimulation(results) {
  const byMode = {};
  for (const r of results) {
    const m = (byMode[r.mode] ||= { replays: 0, turns: 0, checked: 0, matched: 0, fallbacks: 0, asked: 0, errors: 0, ms: [] });
    m.replays += 1;
    if (r.status === 'error') m.errors += 1;
    for (const t of r.turns || []) {
      m.turns += 1;
      if (t.matched != null) { m.checked += 1; if (t.matched) m.matched += 1; }
      if (t.stage === 'fallback' || /fallback/.test(t.intent || '')) m.fallbacks += 1;
      if (t.awaiting === 'slot' || t.stage === 'ask') m.asked += 1;
      m.ms.push(t.ms || 0);
    }
  }
  for (const m of Object.values(byMode)) {
    const s = m.ms.sort((a, b) => a - b);
    m.median_ms = s.length ? s[Math.floor(s.length / 2)] : null;
    delete m.ms;
  }
  return { replays: results.length, by_mode: byMode };
}

/**
 * Run replays × modes in the background, stored as an ai_eval_runs row of kind 'simulation'.
 * @param {{ replays: { title: string, source_session_id?: string|null, messages: object[] }[], modes?: string[] }} p
 * @returns {Promise<{ runId: string, runs: number }>} at once when background, else the finished run.
 */
export async function startSimulation({ replays, modes = Object.keys(MODES), label = null, actor = null, background = true }) {
  const tenantId = currentTenant();
  const list = (replays || []).map((r) => ({ ...r, script: scriptOf(r.messages) })).filter((r) => r.script.length).slice(0, MAX_REPLAYS);
  if (!list.length) throw new Error('nothing to simulate: add at least one customer message');
  const picked = modes.filter((m) => MODES[m]);
  if (!picked.length) throw new Error('pick at least one mode: strict, open or training');
  const running = await one(`SELECT id FROM ai_eval_runs WHERE status = 'running' AND kind = 'simulation' AND started_at > $1`, [Date.now() - 3_600_000]);
  if (running) throw Object.assign(new Error(`a simulation is already running (${running.id})`), { status: 409 });

  const runId = `sim_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const now = nowMs();
  const plan = list.flatMap((rp) => picked.map((mode) => ({ rp, mode })));
  await q(`INSERT INTO ai_eval_runs (id, kind, status, label, created_by, options, summary, results, started_at, created_at, updated_at)
           VALUES ($1, 'simulation', 'running', $2, $3, $4::jsonb, $5::jsonb, '[]'::jsonb, $6, $6, $6)`,
  [runId, label, actor,
    JSON.stringify({ modes: picked, replays: list.map((r) => ({ title: r.title, source_session_id: r.source_session_id || null, messages: r.script.length })) }),
    JSON.stringify({ replays: 0, of: plan.length }), now]);

  const work = () => withTenant(tenantId, async () => {
    const results = [];
    try {
      for (const { rp, mode } of plan) {
        // eslint-disable-next-line no-await-in-loop
        const r = await replayOne(rp.script, mode, { runId, title: rp.title }).catch((e) => ({ mode, status: 'error', reason: e.message, turns: [] }));
        results.push({ title: rp.title, source_session_id: rp.source_session_id || null, ...r });
        // eslint-disable-next-line no-await-in-loop
        await q(`UPDATE ai_eval_runs SET results = $2::jsonb, summary = $3::jsonb, updated_at = $4 WHERE id = $1`,
          [runId, JSON.stringify(results), JSON.stringify({ ...summarizeSimulation(results), of: plan.length }), nowMs()]);
      }
      const summary = { ...summarizeSimulation(results), of: plan.length };
      const ok = results.every((r) => r.status !== 'error' && (r.turns || []).every((t) => t.matched !== false));
      await q(`UPDATE ai_eval_runs SET status = $2, summary = $3::jsonb, finished_at = $4, updated_at = $4 WHERE id = $1`,
        [runId, ok ? 'passed' : 'failed', JSON.stringify(summary), nowMs()]);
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
