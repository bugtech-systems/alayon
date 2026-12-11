// src/learning/activate.js
// Review → Activate: check first, then go live (CONTEXT.md, Proposal; ADR Q3).
//
// approveProposal(): a person names the Intent and edits its form. Nothing reaches customers yet:
//   - a new Intent is saved as a draft;
//   - the phrasings the approval adds are trained but hidden (metadata.awaiting_check) from every
//     Turn except the check's own;
//   - the check replays the new phrasings and a sample of the Regression set, each Turn seeing the
//     changed Intent as an overlay.
// Passing saves the change through the Intent module as one live version, with its phrasings and
// Procedure. Failing switches the hidden rows off; the Intent stays as it was (a new one stays a draft).
import { q, one, nowMs, currentTenant, withTenant } from '../db.js';
import { invalidateTenant } from '../runtime/cache.js';
import { log } from '../logger.js';
import { loadIntent, saveIntent, restore, intentProblem, IntentError } from '../intents/intent.js';
import { createProcedure, activateProcedure } from '../memory/store.js';

const NAME_RE = /^[a-z][a-z0-9_]{2,63}$/;

// Intent-form fields an approval may set. Omitted (or null) fields keep the Intent's value.
const FORM_FIELDS = ['description', 'scope', 'slot_schema', 'next_intents', 'response_template', 'flow_mode', 'priority',
  'confidence_threshold', 'tool_payload_map', 'confirmation_required', 'confirmation_template', 'fallback_message', 'is_terminal'];

/** The Intent fields an approval's edits change. Pure. */
export function intentFields(edits = {}, existing = null) {
  const out = {};
  for (const f of FORM_FIELDS) if (edits[f] !== undefined && edits[f] !== null) out[f] = edits[f];
  if (edits.tool_name !== undefined && edits.tool_name !== null) {
    out.requires_tool = Boolean(edits.tool_name);
    if (edits.tool_name) out.tool_name = edits.tool_name;
  }
  if (edits.title) out.metadata = { ...(existing?.metadata || {}), title: edits.title };
  return out;
}

export const GATE = { minNewIntent: 0.6, minRegression: 0.7, maxRegressionDrop: 0.05, regressionSample: 30 };

/* ── Evaluator ─────────────────────────────────────────────────
 * Default: run each utterance as a fresh conversation through the live
 * engine and compare the intent. Tests (and a future batch runner) can
 * swap it with setEvaluator().
 */
let evaluator = async ({ cases, candidate = null }) => {
  const { runTurn } = await import('../langchain/turn.js');
  const overrides = candidate ? { candidate_intent: candidate.name, candidate_row: candidate.row } : {};
  const out = [];
  for (const [i, c] of cases.entries()) {
    try {
      // A fresh conversation per case. Not a contact number: digits in a made-up
      // number fail phone validation and every case would fall back.
      const r = await runTurn({ channel: 'eval', conversationId: `eval_gate_${Date.now()}_${i}`, text: c.text, returnTrace: false, overrides });
      out.push({ ...c, got: r?.intent || null, ok: !r?.error && r?.intent === c.expected, ...(r?.error ? { error: 'turn failed' } : {}) });
    } catch (e) {
      out.push({ ...c, got: null, ok: false, error: e.message });
    }
  }
  return out;
};
export function setEvaluator(fn) { evaluator = fn; }

const acc = (rows) => (rows.length ? rows.filter((r) => r.ok).length / rows.length : null);

/**
 * @param {string} id               proposal id
 * @param {object} edits            { name, description?, scope?, examples?, slot_schema?, next_intents?, tool_name?, response_template? }
 *                                  plus the rest of the Studio intent form (intents/draft.js): title, flow_mode, priority,
 *                                  confidence_threshold, tool_payload_map, confirmation_required, confirmation_template,
 *                                  fallback_message, is_terminal. Omitted fields keep the intent's current value.
 * @param {object} o
 * @param {string} o.reviewer
 * @param {boolean} [o.wait=false]  wait for the check (tests); else it runs in the background
 * @param {Function} [o.trainer]    writes one training row; defaults to upsertTraining (embeds via Ollama)
 * @param {object} [o.procedure]    the Intent's Procedure ({ goal, preconditions, steps }); goes live with it
 * @param {string} [o.learnedAs]    the agent's own account of what it learned, kept on the Procedure
 */
export async function approveProposal(id, edits = {}, { reviewer, wait = false, trainer = defaultTrainer, procedure = null, learnedAs = null } = {}) {
  const p = await one(`SELECT * FROM ai_intent_proposals WHERE id = $1 AND pick IS NULL`, [id]);
  if (!p) return { ok: false, status: 404, error: 'proposal not found' };
  if (!['pending', 'ready', 'eval_failed'].includes(p.status)) return { ok: false, status: 409, error: `proposal is ${p.status}` };
  const name = String(edits.name || p.suggested_name || '').trim();
  if (!NAME_RE.test(name)) return { ok: false, status: 400, error: 'name must be lowercase letters, numbers and _ (3-64 chars)' };

  const clusterRows = p.cluster_id
    ? await q(`SELECT id, utterance FROM ai_intent_proposals WHERE cluster_id = $1 AND pick IS NULL AND status IN ('pending','ready','eval_failed')`, [p.cluster_id])
    : [{ id: p.id, utterance: p.utterance }];
  const examples = [...new Set((Array.isArray(edits.examples) && edits.examples.length ? edits.examples : clusterRows.map((r) => r.utterance))
    .map((s) => String(s).trim()).filter(Boolean))].slice(0, 50);
  if (examples.length < 2) return { ok: false, status: 400, error: 'add at least 2 example messages' };
  const proposalIds = clusterRows.map((r) => r.id);

  const existing = await loadIntent(name).catch(() => null);
  const fields = intentFields(edits, existing);
  if (!existing && !fields.description) fields.description = `Learned from ${proposalIds.length} message(s)`;
  const problem = intentProblem({ ...(existing || {}), ...fields, name, status: 'active' });
  if (problem) return { ok: false, status: 400, error: problem };

  // 1. A new Intent waits as a draft. A live one is not touched until the check passes.
  let intent = existing;
  if (!existing) {
    try {
      intent = await saveIntent({ name, ...fields, status: 'draft' },
        { by: reviewer, reason: 'proposal', embed: false, provenance: { source: 'proposal', proposal_ids: proposalIds, reviewer } });
    } catch (e) {
      if (e instanceof IntentError) return { ok: false, status: e.status, error: e.message };
      throw e;
    }
  }
  const proc = procedure
    ? await createProcedure({ ...procedure, intent: name }, { by: reviewer, provenance: { source: 'proposal', proposal_id: id }, learnedAs }).catch((e) => {
      log.warn('[learning] procedure draft failed', e?.message); return null;
    })
    : null;

  // 2. The phrasings this approval adds, trained but hidden until the check passes.
  const known = new Set((existing?.phrasings || []).map((t) => String(t).toLowerCase()));
  const added = examples.filter((t) => !known.has(t.toLowerCase()));
  const trainingIds = [];
  for (const text of added) {
    try {
      // eslint-disable-next-line no-await-in-loop
      trainingIds.push(await trainer({ intent: name, currentIntent: name, scope: fields.scope || intent?.scope || 'general', kind: 'example',
        userText: text, source: 'proposal', metadata: { awaiting_check: name, proposal_id: id } }));
    } catch (e) { log.warn('[learning] training row failed', e?.message); }
  }
  await q(
    `UPDATE ai_intent_proposals SET status = 'evaluating', intent_id = $2, intent_name = $3, reviewer = $4, updated_at = $5
      WHERE id = ANY($1::text[])`, [proposalIds, intent.id, name, reviewer, nowMs()]);
  await invalidateTenant(currentTenant());

  // 3. The check (background unless wait).
  const change = { name, intentId: intent.id, fields, added, trainingIds, examples, proposalIds, reviewer,
    procedureId: proc?.id || null, candidate: { name, row: { ...(intent || {}), ...fields, name } } };
  const tenant = currentTenant();
  const gate = () => withTenant(tenant, () => runGate(change));
  const out = { ok: true, intent_id: intent.id, procedure_id: proc?.id || null };
  if (wait) return { ...out, status: 200, ...(await gate()) };
  gate().catch((e) => log.error('[learning] approval check crashed', e?.message));
  return { ...out, status: 202, state: 'evaluating' };
}

async function runGate({ name, intentId, fields, added, trainingIds, examples, proposalIds, reviewer, procedureId, candidate }) {
  const settings = await one(`SELECT metadata FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`);
  const baseline = Number(settings?.metadata?.eval_baseline?.regression_accuracy ?? NaN);
  const regressionRows = await q(
    `SELECT user_text AS text, COALESCE(current_intent, intent) AS expected FROM ai_training
      WHERE deleted_at IS NULL AND is_active AND kind IN ('example','promoted') AND metadata->>'awaiting_check' IS NULL
        AND COALESCE(current_intent, intent) IS NOT NULL AND COALESCE(current_intent, intent) <> $1
      ORDER BY random() LIMIT $2`, [name, GATE.regressionSample]);
  const cases = [
    ...examples.map((text) => ({ text, expected: name, set: 'new' })),
    ...regressionRows.map((r) => ({ ...r, set: 'regression' })),
  ];
  const results = await evaluator({ cases, intentName: name, candidate });
  const newAcc = acc(results.filter((r) => r.set === 'new'));
  const regAcc = acc(results.filter((r) => r.set === 'regression'));
  const regFloor = Math.max(GATE.minRegression, Number.isFinite(baseline) ? baseline - GATE.maxRegressionDrop : 0);
  const passed = newAcc != null && newAcc >= GATE.minNewIntent && (regAcc == null || regAcc >= regFloor);
  const errors = results.filter((r) => r.error).length;
  const evalRecord = {
    passed, new_intent_accuracy: newAcc, regression_accuracy: regAcc, regression_floor: regFloor, errors,
    ...(errors > results.length / 2 ? { error: `The check could not run: ${errors} of ${results.length} test turns failed. Check the AI server in Settings, then approve again.` } : {}),
    cases: results.length, failures: results.filter((r) => !r.ok).slice(0, 20), at: nowMs(),
  };
  const ids = trainingIds.filter(Boolean);

  if (passed) {
    // One live version: the form, the phrasings and the Procedure together.
    const current = await loadIntent(intentId);
    const saved = await saveIntent(
      { id: intentId, ...fields, status: 'active', phrasings: [...(current?.phrasings || []), ...added] },
      { by: reviewer, reason: 'approve_proposal', embed: false,
        provenance: { source: 'proposal', proposal_ids: proposalIds, training_ids: ids, reviewer, approved_at: nowMs() } });
    if (ids.length) await q(`UPDATE ai_training SET metadata = metadata - 'awaiting_check', updated_at = $2 WHERE id = ANY($1::text[])`, [ids, nowMs()]);
    if (procedureId) await activateProcedure(procedureId);
    evalRecord.version = saved?.version ?? null;
    await q(`UPDATE ai_intent_proposals SET status = 'approved', eval = $2, updated_at = $3 WHERE id = ANY($1::text[])`,
      [proposalIds, JSON.stringify(evalRecord), nowMs()]);
    if (regAcc != null) {
      await q(`UPDATE ai_settings SET metadata = COALESCE(metadata,'{}'::jsonb) || jsonb_build_object('eval_baseline', $1::jsonb)
                WHERE tenant_id = app_tenant()`, [JSON.stringify({ regression_accuracy: regAcc, at: nowMs(), intent: name })]);
    }
  } else {
    if (ids.length) await q(`UPDATE ai_training SET is_active = FALSE, updated_at = $2 WHERE id = ANY($1::text[])`, [ids, nowMs()]);
    await q(`UPDATE ai_intent_proposals SET status = 'eval_failed', eval = $2, updated_at = $3 WHERE id = ANY($1::text[])`,
      [proposalIds, JSON.stringify(evalRecord), nowMs()]);
  }
  await invalidateTenant(currentTenant()).catch(() => {});
  return { state: passed ? 'approved' : 'eval_failed', eval: evalRecord, intent_id: intentId };
}

/**
 * Undo an Intent's latest approval: an Intent that was live before it goes back to that version
 * (as a new version); one that was not live (new, draft or retired) is retired. The training rows
 * the approval added are switched off.
 */
export async function rollbackIntent(name, { reviewer, reason = 'rollback', trainingIds = null } = {}) {
  const last = await one(
    `SELECT * FROM ai_intent_versions WHERE intent_name = $1 AND reason = 'approve_proposal' ORDER BY created_at DESC LIMIT 1`, [name]);
  if (!last) return { ok: false, status: 404, error: 'no version to roll back to' };
  const current = await loadIntent(last.intent_id, { includeDeleted: true });
  if (!current) return { ok: false, status: 404, error: 'intent not found' };
  const snap = last.snapshot || {};
  const wasLive = Boolean(snap.id) && (snap.status ? snap.status === 'active' : snap.is_active !== false);
  const ids = trainingIds || current.provenance?.training_ids || null;
  try {
    if (wasLive) await restore(current.name, last.id, { by: reviewer, embed: false });
    else await saveIntent({ id: current.id, status: 'retired' }, { by: reviewer, reason, embed: false });
  } catch (e) {
    if (e instanceof IntentError) return { ok: false, status: e.status, error: e.message };
    throw e;
  }
  const t = nowMs();
  if (ids?.length) {
    await q(`UPDATE ai_training SET is_active = FALSE, updated_at = $2 WHERE id = ANY($1::text[])`, [ids, t]);
  } else {
    // Approvals made before training ids were kept: what they trained is told by source and time.
    await q(
      `UPDATE ai_training SET is_active = FALSE, updated_at = $3
        WHERE source = 'proposal' AND COALESCE(current_intent, intent) = $1 AND created_at >= $2`,
      [current.name, last.created_at, t]);
  }
  // Mark this approval as consumed so a second rollback goes one step further back.
  await q(`UPDATE ai_intent_versions SET reason = 'approve_proposal_rolled_back' WHERE id = $1`, [last.id]);
  await invalidateTenant(currentTenant());
  return { ok: true, status: 200, intent: name, restored_version: wasLive ? snap.version ?? null : null, retired: !wasLive };
}

export { versions as listVersions } from '../intents/intent.js';

async function defaultTrainer(row) {
  const { upsertTraining } = await import('../langchain/retrieve.js');
  return upsertTraining(row);
}
