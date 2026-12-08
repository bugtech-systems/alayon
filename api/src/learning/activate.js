// src/learning/activate.js
// Review → Activate, with a regression gate and rollback.
//
// approveProposal(): a person names the intent and edits examples, slots,
// tools and next intents. The intent goes live as a new version (the
// previous row is snapshotted), its examples become training rows, and the
// eval gate runs. If the gate fails, the change is rolled back automatically.
import { q, one, tx, newId, nowMs, currentTenant, withTenant } from '../db.js';
import { invalidateTenant } from '../runtime/cache.js';
import { log } from '../logger.js';

const NAME_RE = /^[a-z][a-z0-9_]{2,63}$/;
const RESTORE_COLS = ['name', 'scope', 'description', 'priority', 'model_name', 'system_prompt', 'response_template',
  'temperature', 'confidence_threshold', 'flow_mode', 'is_terminal', 'next_intents', 'exit_prompt', 'fallback_intent',
  'fallback_message', 'slot_schema', 'tool_name', 'tool_payload_map', 'requires_tool', 'confirmation_required',
  'confirmation_template', 'examples', 'is_active', 'metadata', 'deleted_at', 'version', 'status', 'provenance'];

// Intent-form fields an approval may set beyond the original proposal edits.
const EXTRA_COLS = ['flow_mode', 'priority', 'confidence_threshold', 'tool_payload_map', 'requires_tool',
  'confirmation_required', 'confirmation_template', 'fallback_message', 'is_terminal', 'metadata'];
const EXTRA_TYPES = ['text', 'integer', 'numeric', 'jsonb', 'boolean', 'boolean', 'text', 'text', 'boolean', 'jsonb'];
const extraSet = () => EXTRA_COLS.map((col, i) => `${col} = COALESCE($${i + 2}::${EXTRA_TYPES[i]}, ${col})`).join(', ');
function extraValues(e, existing) {
  const has = (k) => e[k] !== undefined && e[k] !== null;
  const metadata = has('title') ? { ...(existing?.metadata || {}), title: e.title } : null;
  return [
    has('flow_mode') ? e.flow_mode : null,
    has('priority') ? e.priority : null,
    has('confidence_threshold') ? e.confidence_threshold : null,
    has('tool_payload_map') ? JSON.stringify(e.tool_payload_map) : null,
    has('tool_name') ? Boolean(e.tool_name) : null,
    has('confirmation_required') ? e.confirmation_required : null,
    has('confirmation_template') ? e.confirmation_template : null,
    has('fallback_message') ? e.fallback_message : null,
    has('is_terminal') ? e.is_terminal : null,
    metadata ? JSON.stringify(metadata) : null,
  ];
}

export const GATE = { minNewIntent: 0.6, minRegression: 0.7, maxRegressionDrop: 0.05, regressionSample: 30 };

/* ── Evaluator ─────────────────────────────────────────────────
 * Default: run each utterance as a fresh conversation through the live
 * engine and compare the intent. Tests (and a future batch runner) can
 * swap it with setEvaluator().
 */
let evaluator = async ({ cases }) => {
  const { runTurn } = await import('../langchain/turn.js');
  const out = [];
  for (const [i, c] of cases.entries()) {
    try {
      // A fresh conversation per case. Not a contact number: digits in a made-up
      // number fail phone validation and every case would fall back.
      const r = await runTurn({ channel: 'eval', conversationId: `eval_gate_${Date.now()}_${i}`, text: c.text, returnTrace: false });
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
 * @param {boolean} [o.wait=false]  wait for the eval gate (tests); else it runs in the background
 * @param {Function} [o.trainer]    writes one training row; defaults to upsertTraining (embeds via Ollama)
 */
export async function approveProposal(id, edits = {}, { reviewer, wait = false, trainer = defaultTrainer } = {}) {
  const p = await one(`SELECT * FROM ai_intent_proposals WHERE id = $1`, [id]);
  if (!p) return { ok: false, status: 404, error: 'proposal not found' };
  if (!['pending', 'ready', 'eval_failed'].includes(p.status)) return { ok: false, status: 409, error: `proposal is ${p.status}` };
  const name = String(edits.name || p.suggested_name || '').trim();
  if (!NAME_RE.test(name)) return { ok: false, status: 400, error: 'name must be lowercase letters, numbers and _ (3-64 chars)' };

  const clusterRows = p.cluster_id
    ? await q(`SELECT id, utterance FROM ai_intent_proposals WHERE cluster_id = $1 AND status IN ('pending','ready','eval_failed')`, [p.cluster_id])
    : [{ id: p.id, utterance: p.utterance }];
  const examples = [...new Set((Array.isArray(edits.examples) && edits.examples.length ? edits.examples : clusterRows.map((r) => r.utterance))
    .map((s) => String(s).trim()).filter(Boolean))].slice(0, 50);
  if (examples.length < 2) return { ok: false, status: 400, error: 'add at least 2 example messages' };

  const proposalIds = clusterRows.map((r) => r.id);
  const t = nowMs();

  // 1. Activate as a new version (snapshot first).
  const { intentId, version } = await tx(async (c) => {
    const existing = (await c.query(`SELECT * FROM ai_intents WHERE name = $1 AND deleted_at IS NULL LIMIT 1`, [name])).rows[0] || null;
    const nextVersion = (existing?.version || 0) + 1;
    const iid = existing?.id || newId('int');
    await c.query(
      `INSERT INTO ai_intent_versions (id, intent_id, intent_name, version, snapshot, reason, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,'approve_proposal',$6,$7)`,
      [newId('iv'), iid, name, nextVersion, JSON.stringify(existing || {}), reviewer, t]);
    const prov = { proposal_ids: proposalIds, reviewer, approved_at: t };
    const nextIntents = Array.isArray(edits.next_intents) ? edits.next_intents : (existing?.next_intents || []);
    if (existing) {
      await c.query(`UPDATE ai_intents SET ${extraSet()} WHERE id = $1`,
        [existing.id, ...extraValues(edits, existing)]);
      await c.query(
        `UPDATE ai_intents SET description = COALESCE($2, description), scope = COALESCE($3, scope),
                slot_schema = COALESCE($4::jsonb, slot_schema), next_intents = $5::text[], tool_name = COALESCE($6, tool_name),
                response_template = COALESCE($7, response_template), examples = $8::jsonb,
                is_active = TRUE, status = 'active', version = $9, provenance = $10, updated_at = $11
          WHERE id = $1`,
        [iid, edits.description || null, edits.scope || null, edits.slot_schema ? JSON.stringify(edits.slot_schema) : null,
          nextIntents, edits.tool_name || null, edits.response_template || null, JSON.stringify(examples),
          nextVersion, JSON.stringify(prov), t]);
    } else {
      await c.query(
        `INSERT INTO ai_intents (id, name, scope, description, slot_schema, next_intents, tool_name, response_template,
                                 examples, is_active, status, version, provenance, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6::text[],$7,$8,$9::jsonb,TRUE,'active',1,$10,$11,$11)`,
        [iid, name, edits.scope || 'general', edits.description || `Learned from ${proposalIds.length} message(s)`,
          JSON.stringify(edits.slot_schema || []), nextIntents, edits.tool_name || null, edits.response_template || null,
          JSON.stringify(examples), JSON.stringify(prov), t]);
      await c.query(`UPDATE ai_intents SET ${extraSet()} WHERE id = $1`,
        [iid, ...extraValues(edits, null)]);
    }
    await c.query(
      `UPDATE ai_intent_proposals SET status = 'evaluating', intent_id = $2, intent_name = $3, reviewer = $4, updated_at = $5
        WHERE id = ANY($1::text[])`, [proposalIds, iid, name, reviewer, t]);
    return { intentId: iid, version: nextVersion };
  });

  // 2. Examples become training rows (embedded for RAG).
  const trainingIds = [];
  for (const text of examples) {
    try {
      trainingIds.push(await trainer({ intent: name, currentIntent: name, scope: edits.scope || 'general', kind: 'example', userText: text, source: 'proposal' }));
    } catch (e) { log.warn('[learning] training row failed', e?.message); }
  }
  await invalidateTenant(currentTenant());

  // 3. Eval gate (background unless wait).
  const tenant = currentTenant();
  const gate = () => withTenant(tenant, () => runGate({ name, intentId, version, examples, proposalIds, trainingIds, reviewer }));
  if (wait) return { ok: true, status: 200, intent_id: intentId, version, ...(await gate()) };
  gate().catch((e) => log.error('[learning] eval gate crashed', e?.message));
  return { ok: true, status: 202, intent_id: intentId, version, state: 'evaluating' };
}

async function runGate({ name, intentId, version, examples, proposalIds, trainingIds, reviewer }) {
  const settings = await one(`SELECT metadata FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`);
  const baseline = Number(settings?.metadata?.eval_baseline?.regression_accuracy ?? NaN);
  const regressionRows = await q(
    `SELECT user_text AS text, COALESCE(current_intent, intent) AS expected FROM ai_training
      WHERE deleted_at IS NULL AND is_active AND kind IN ('example','promoted')
        AND COALESCE(current_intent, intent) IS NOT NULL AND COALESCE(current_intent, intent) <> $1
      ORDER BY random() LIMIT $2`, [name, GATE.regressionSample]);
  const cases = [
    ...examples.map((text) => ({ text, expected: name, set: 'new' })),
    ...regressionRows.map((r) => ({ ...r, set: 'regression' })),
  ];
  const results = await evaluator({ cases, intentName: name });
  const newAcc = acc(results.filter((r) => r.set === 'new'));
  const regAcc = acc(results.filter((r) => r.set === 'regression'));
  const regFloor = Math.max(GATE.minRegression, Number.isFinite(baseline) ? baseline - GATE.maxRegressionDrop : 0);
  const passed = newAcc != null && newAcc >= GATE.minNewIntent && (regAcc == null || regAcc >= regFloor);
  const errors = results.filter((r) => r.error).length;
  const evalRecord = {
    passed, new_intent_accuracy: newAcc, regression_accuracy: regAcc, regression_floor: regFloor, errors,
    ...(errors > results.length / 2 ? { error: `The check could not run: ${errors} of ${results.length} test turns failed. Check the AI server in Settings, then approve again.` } : {}),
    cases: results.length, failures: results.filter((r) => !r.ok).slice(0, 20), version, at: nowMs(),
  };

  if (passed) {
    await q(`UPDATE ai_intent_proposals SET status = 'approved', eval = $2, updated_at = $3 WHERE id = ANY($1::text[])`,
      [proposalIds, JSON.stringify(evalRecord), nowMs()]);
    if (regAcc != null) {
      await q(`UPDATE ai_settings SET metadata = COALESCE(metadata,'{}'::jsonb) || jsonb_build_object('eval_baseline', $1::jsonb)
                WHERE tenant_id = app_tenant()`, [JSON.stringify({ regression_accuracy: regAcc, at: nowMs(), intent: name })]);
    }
  } else {
    await rollbackIntent(name, { reviewer: 'eval_gate', reason: 'eval_failed', trainingIds });
    await q(`UPDATE ai_intent_proposals SET status = 'eval_failed', eval = $2, updated_at = $3 WHERE id = ANY($1::text[])`,
      [proposalIds, JSON.stringify(evalRecord), nowMs()]);
  }
  return { state: passed ? 'approved' : 'eval_failed', eval: evalRecord, intent_id: intentId };
}

/**
 * Put an intent back to the version before its latest change. A brand-new
 * intent is retired. Training rows added by that change are switched off.
 */
export async function rollbackIntent(name, { reviewer, reason = 'rollback', trainingIds = null } = {}) {
  const last = await one(
    `SELECT * FROM ai_intent_versions WHERE intent_name = $1 AND reason = 'approve_proposal' ORDER BY created_at DESC LIMIT 1`, [name]);
  if (!last) return { ok: false, status: 404, error: 'no version to roll back to' };
  const current = await one(`SELECT * FROM ai_intents WHERE id = $1`, [last.intent_id]);
  const t = nowMs();
  await tx(async (c) => {
    await c.query(
      `INSERT INTO ai_intent_versions (id, intent_id, intent_name, version, snapshot, reason, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [newId('iv'), last.intent_id, name, (current?.version || 0) + 1, JSON.stringify(current || {}), reason, reviewer, t]);
    const snap = last.snapshot || {};
    if (!snap.id) {
      await c.query(`UPDATE ai_intents SET is_active = FALSE, status = 'retired', updated_at = $2 WHERE id = $1`, [last.intent_id, t]);
    } else {
      const sets = RESTORE_COLS.map((col) => `${col} = r.${col}`).join(', ');
      await c.query(
        `UPDATE ai_intents i SET ${sets}, updated_at = $2
           FROM jsonb_populate_record(NULL::ai_intents, $1::jsonb) r WHERE i.id = r.id`,
        [JSON.stringify(snap), t]);
    }
    if (trainingIds?.length) {
      await c.query(`UPDATE ai_training SET is_active = FALSE, updated_at = $2 WHERE id = ANY($1::text[])`, [trainingIds, t]);
    } else {
      await c.query(
        `UPDATE ai_training SET is_active = FALSE, updated_at = $3
          WHERE source = 'proposal' AND COALESCE(current_intent, intent) = $1 AND created_at >= $2`,
        [name, last.created_at, t]);
    }
    // Mark this approval as consumed so a second rollback goes one step further back.
    await c.query(`UPDATE ai_intent_versions SET reason = 'approve_proposal_rolled_back' WHERE id = $1`, [last.id]);
  });
  await invalidateTenant(currentTenant());
  return { ok: true, status: 200, intent: name, restored_version: last.snapshot?.version ?? null, retired: !last.snapshot?.id };
}

export async function listVersions(name) {
  return q(`SELECT id, intent_id, intent_name, version, reason, created_by, created_at, snapshot
              FROM ai_intent_versions WHERE intent_name = $1 ORDER BY created_at DESC LIMIT 50`, [name]);
}

async function defaultTrainer(row) {
  const { upsertTraining } = await import('../langchain/retrieve.js');
  return upsertTraining(row);
}

/**
 * Put an intent back to a saved version (any snapshot in ai_intent_versions).
 * The current state is snapshotted first, so a restore can itself be undone.
 * A snapshot of "before it existed" retires the intent.
 */
export async function restoreVersion(name, versionId, { reviewer } = {}) {
  const target = await one(`SELECT * FROM ai_intent_versions WHERE id = $1 AND intent_name = $2`, [versionId, name]);
  if (!target) return { ok: false, status: 404, error: 'version not found' };
  const current = await one(`SELECT * FROM ai_intents WHERE id = $1`, [target.intent_id]);
  if (!current) return { ok: false, status: 404, error: 'intent not found' };
  const t = nowMs();
  const nextVersion = (current.version || 0) + 1;
  await tx(async (c) => {
    await c.query(
      `INSERT INTO ai_intent_versions (id, intent_id, intent_name, version, snapshot, reason, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5,'restore',$6,$7)`,
      [newId('iv'), current.id, name, current.version || 1, JSON.stringify(current), reviewer, t]);
    const snap = target.snapshot || {};
    if (!snap.id) {
      await c.query(`UPDATE ai_intents SET is_active = FALSE, status = 'retired', version = $2, updated_at = $3 WHERE id = $1`, [current.id, nextVersion, t]);
    } else {
      // Restore every column but the version counter, which keeps counting up.
      const sets = RESTORE_COLS.filter((col) => col !== 'version').map((col) => `${col} = r.${col}`).join(', ');
      await c.query(
        `UPDATE ai_intents i SET ${sets}, version = $2, updated_at = $3
           FROM jsonb_populate_record(NULL::ai_intents, $1::jsonb) r WHERE i.id = r.id`,
        [JSON.stringify(snap), nextVersion, t]);
    }
  });
  await invalidateTenant(currentTenant());
  return { ok: true, status: 200, intent: name, restored_from: target.version, version: nextVersion, retired: !target.snapshot?.id };
}
