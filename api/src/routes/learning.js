// src/routes/learning.js — review queue, Train Mode, procedures, versions.
import { Router } from 'express';
import { z } from 'zod';
import { q, one, newId, nowMs, tx, currentTenant } from '../db.js';
import { listProposals, getProposal, rejectProposal, recordProposal } from '../learning/proposals.js';
import { approveProposal, rollbackIntent, listVersions } from '../learning/activate.js';
import { clusterProposals } from '../learning/cluster.js';
import { listDrafts, sendDraft, discardDraft } from '../learning/drafts.js';
import { invalidateTenant } from '../runtime/cache.js';
import { checkIntent } from '../intents/draft.js';
import { createProcedure } from '../memory/store.js';
import { Procedure, issues } from '../memory/schemas.js';
import { isExcluded } from '../learning/inbox.js';
import { intentTools } from './intentStudio.js';
import { learnedSnapshot, learnedDiff } from '../memory/usage.js';
import { suggest, listSuggestions, approveSuggestion, rejectSuggestion, KINDS } from '../learning/suggestions.js';

export const learningRouter = Router();
const who = (req) => req.user?.username || req.user?.id || 'unknown';
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const send = (res, out) => res.status(out.status || (out.ok === false ? 400 : 200)).json(out);

/* ── Summary + Train Mode ─────────────────────────────── */
learningRouter.get('/learning/summary', wrap(async (_req, res) => {
  const [p, d, s] = await Promise.all([
    one(`SELECT count(*) FILTER (WHERE status='pending')::int AS pending, count(*) FILTER (WHERE status='ready')::int AS ready,
                count(*) FILTER (WHERE status='evaluating')::int AS evaluating, count(*) FILTER (WHERE status='eval_failed')::int AS eval_failed
           FROM ai_intent_proposals`),
    one(`SELECT count(*)::int AS pending FROM ai_reply_drafts WHERE status = 'pending'`),
    one(`SELECT train_mode FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`),
  ]);
  res.json({ ok: true, train_mode: s?.train_mode || 'off', proposals: p, drafts: d });
}));

const TrainModeBody = z.object({ train_mode: z.enum(['off', 'guided', 'free']).nullable(), session_id: z.string().optional() });
learningRouter.put('/learning/train-mode', wrap(async (req, res) => {
  const body = TrainModeBody.parse(req.body || {});
  if (body.session_id) {
    const row = await one(`UPDATE ai_sessions SET train_mode = $2, updated_at = $3 WHERE id = $1 RETURNING id, train_mode`,
      [body.session_id, body.train_mode, nowMs()]);
    if (!row) return res.status(404).json({ ok: false, error: 'session not found' });
    return res.json({ ok: true, session: row });
  }
  if (!body.train_mode) return res.status(400).json({ ok: false, error: 'train_mode is required' });
  await q(`UPDATE ai_settings SET train_mode = $1, updated_at = $2 WHERE tenant_id = app_tenant()`, [body.train_mode, nowMs()]);
  await invalidateTenant(currentTenant());
  res.json({ ok: true, train_mode: body.train_mode });
}));

/* ── Proposals ─────────────────────────────────────────── */
learningRouter.get('/learning/proposals', wrap(async (req, res) => {
  res.json({ ok: true, rows: await listProposals({ status: req.query.status || null, limit: req.query.limit }) });
}));
learningRouter.get('/learning/proposals/:id', wrap(async (req, res) => {
  const p = await getProposal(req.params.id);
  if (!p) return res.status(404).json({ ok: false, error: 'not found' });
  const cluster = p.cluster_id
    ? await q(`SELECT id, utterance, confidence, status, created_at FROM ai_intent_proposals WHERE cluster_id = $1 ORDER BY created_at`, [p.cluster_id])
    : [p];
  res.json({ ok: true, proposal: p, cluster });
}));
learningRouter.post('/learning/proposals', wrap(async (req, res) => {
  const { utterance } = z.object({ utterance: z.string().min(2).max(1000) }).parse(req.body || {});
  res.status(201).json({ ok: true, id: await recordProposal({ utterance, source: 'operator' }) });
}));
learningRouter.post('/learning/proposals/cluster', wrap(async (req, res) => {
  res.json({ ok: true, ...(await clusterProposals({ minSize: Number(req.body?.min_size) || 3, minSessions: Number(req.body?.min_sessions) || 2 })) });
}));

const ApproveBody = z.object({
  name: z.string(),
  description: z.string().max(500).optional(),
  scope: z.string().max(64).optional(),
  examples: z.array(z.string().max(500)).max(50).optional(),
  slot_schema: z.array(z.any()).optional(),
  next_intents: z.array(z.string()).optional(),
  tool_name: z.string().nullable().optional(),
  response_template: z.string().max(2000).nullable().optional(),
  // The rest of the Studio intent form (intents/draft.js). When title is sent the whole
  // form is checked like POST /intents/check, and its procedure steps become a draft procedure.
  title: z.string().optional(),
  // A typed procedure for the intent (Studio v2 §6.1) and the reviewed "Learned as" text (§7.5).
  procedure: z.any().optional(),
  learned_as: z.string().trim().max(1200).nullable().optional(),
}).passthrough();
learningRouter.post('/learning/proposals/:id/approve', wrap(async (req, res) => {
  const { procedure: typedRaw, learned_as: learnedText = null, ...parsedEdits } = ApproveBody.parse(req.body || {});
  let edits = parsedEdits;
  let steps = [];
  let typed = null;
  if (typedRaw) {
    const parsed = Procedure.safeParse({ ...typedRaw, intent: edits.name });
    if (!parsed.success) return res.status(400).json({ ok: false, error: 'the procedure has errors', issues: issues(parsed.error) });
    typed = parsed.data;
  }
  if (edits.title !== undefined) {
    const intents = await q(`SELECT name, scope FROM ai_intents WHERE deleted_at IS NULL`);
    const checked = checkIntent(edits, { tools: intentTools(), intents, editing: edits.name });
    if (!checked.ok) return res.status(400).json({ ok: false, error: 'the intent form has errors', checks: checked.checks });
    const { procedure_steps: proposedSteps, knowledge_needed: _knowledge, ...form } = checked.draft;
    steps = proposedSteps;
    edits = form;
  }
  const out = await approveProposal(req.params.id, edits, { reviewer: who(req), wait: req.query.wait === '1' });
  if (out.ok && typed) {
    const procedure = await createProcedure(typed, {
      by: who(req), provenance: { source: 'proposal', proposal_id: req.params.id }, learnedAs: learnedText,
    }).catch(() => null);
    out.procedure_id = procedure?.id || null;
  } else if (out.ok && steps.length) {
    const procedure = await createProcedure({
      intent: edits.name, goal: edits.description, preconditions: [],
      steps: steps.map((st, i) => ({ no: i + 1, instruction: st.instruction, tool: st.tool, args_map: {}, requires: [], on_success: null, on_failure: null, next_intent: null })),
    }, { by: who(req), provenance: { source: 'proposal', proposal_id: req.params.id }, learnedAs: learnedText }).catch(() => null);
    out.procedure_id = procedure?.id || null;
  }
  if (out.ok && learnedText) {
    await q(`UPDATE ai_intent_proposals SET suggested = COALESCE(suggested, '{}'::jsonb) || jsonb_build_object('learned_as', $2::text) WHERE id = $1`,
      [req.params.id, learnedText]).catch(() => {});
  }
  send(res, out);
}));
learningRouter.post('/learning/proposals/:id/reject', wrap(async (req, res) => {
  const row = await rejectProposal(req.params.id, { reviewer: who(req), note: req.body?.note });
  if (!row) return res.status(409).json({ ok: false, error: 'proposal cannot be rejected in its current state' });
  res.json({ ok: true, proposal: row });
}));

/* ── Intent versions ───────────────────────────────────── */
learningRouter.get('/learning/intents/:name/versions', wrap(async (req, res) => {
  res.json({ ok: true, rows: await listVersions(req.params.name) });
}));
learningRouter.post('/learning/intents/:name/rollback', wrap(async (req, res) => {
  send(res, await rollbackIntent(req.params.name, { reviewer: who(req) }));
}));

/* ── Guided drafts ─────────────────────────────────────── */
learningRouter.get('/learning/drafts', wrap(async (req, res) => {
  res.json({ ok: true, rows: await listDrafts({ status: req.query.status ?? 'pending', limit: req.query.limit }) });
}));
learningRouter.post('/learning/drafts/:id/send', wrap(async (req, res) => {
  const body = z.object({ reply: z.string().max(1000).optional(), intent: z.string().max(64).optional() }).parse(req.body || {});
  send(res, await sendDraft(req.params.id, { ...body, reviewer: who(req) }));
}));
learningRouter.post('/learning/drafts/:id/discard', wrap(async (req, res) => {
  const ok = await discardDraft(req.params.id, { reviewer: who(req) });
  res.status(ok ? 200 : 409).json({ ok });
}));

/* ── Procedures ────────────────────────────────────────── */
const Step = z.object({
  description: z.string().max(500),
  tool_name: z.string().max(128).nullable().optional(),
  args_map: z.record(z.string(), z.any()).optional(),
  prerequisites: z.array(z.string()).optional(),
  next_on_success: z.number().int().nullable().optional(),
  next_on_failure: z.number().int().nullable().optional(),
  next_intent: z.string().max(64).nullable().optional(),
});
const ProcBody = z.object({
  intent_name: z.string().regex(/^[a-z][a-z0-9_]{2,63}$/),
  backbone: z.array(z.object({ milestone: z.union([z.string(), z.number()]), description: z.string() })).optional(),
  steps: z.array(Step).max(30),
});

async function saveSteps(c, procedureId, steps) {
  await c.query(`DELETE FROM ai_procedure_steps WHERE procedure_id = $1`, [procedureId]);
  for (const [i, s] of steps.entries()) {
    await c.query(
      `INSERT INTO ai_procedure_steps (id, procedure_id, step_no, description, tool_name, args_map, prerequisites,
                                       next_on_success, next_on_failure, next_intent, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [newId('pst'), procedureId, i + 1, s.description, s.tool_name || null, JSON.stringify(s.args_map || {}),
        JSON.stringify(s.prerequisites || []), s.next_on_success ?? null, s.next_on_failure ?? null, s.next_intent || null, nowMs()]);
  }
}

learningRouter.get('/learning/procedures', wrap(async (req, res) => {
  res.json({ ok: true, rows: await q(
    `SELECT p.*, (SELECT count(*)::int FROM ai_procedure_steps s WHERE s.procedure_id = p.id) AS step_count
       FROM ai_procedures p
      WHERE ($1::text IS NULL OR p.intent_name = $1) AND ($2::text IS NULL OR p.status = $2)
      ORDER BY p.intent_name, p.version DESC LIMIT 200`, [req.query.intent || null, req.query.status || null]) });
}));
learningRouter.get('/learning/procedures/:id', wrap(async (req, res) => {
  const p = await one(`SELECT * FROM ai_procedures WHERE id = $1`, [req.params.id]);
  if (!p) return res.status(404).json({ ok: false, error: 'not found' });
  const steps = await q(`SELECT * FROM ai_procedure_steps WHERE procedure_id = $1 ORDER BY step_no`, [p.id]);
  res.json({ ok: true, procedure: p, steps });
}));
learningRouter.post('/learning/procedures', wrap(async (req, res) => {
  const body = ProcBody.parse(req.body || {});
  const id = newId('proc');
  const t = nowMs();
  await tx(async (c) => {
    const v = (await c.query(`SELECT COALESCE(max(version),0)+1 AS v FROM ai_procedures WHERE intent_name = $1`, [body.intent_name])).rows[0].v;
    await c.query(
      `INSERT INTO ai_procedures (id, intent_name, version, status, backbone, created_by, provenance, created_at, updated_at)
       VALUES ($1,$2,$3,'draft',$4,$5,$6,$7,$7)`,
      [id, body.intent_name, v, JSON.stringify(body.backbone || body.steps.map((s, i) => ({ milestone: i + 1, description: s.description }))),
        who(req), JSON.stringify({ source: 'studio' }), t]);
    await saveSteps(c, id, body.steps);
  });
  res.status(201).json({ ok: true, id });
}));
learningRouter.put('/learning/procedures/:id', wrap(async (req, res) => {
  const body = ProcBody.parse(req.body || {});
  const p = await one(`SELECT status FROM ai_procedures WHERE id = $1`, [req.params.id]);
  if (!p) return res.status(404).json({ ok: false, error: 'not found' });
  if (p.status !== 'draft') return res.status(409).json({ ok: false, error: 'only drafts can be edited; save as a new draft instead' });
  await tx(async (c) => {
    await c.query(`UPDATE ai_procedures SET intent_name = $2, backbone = $3, updated_at = $4 WHERE id = $1`,
      [req.params.id, body.intent_name, JSON.stringify(body.backbone || body.steps.map((s, i) => ({ milestone: i + 1, description: s.description }))), nowMs()]);
    await saveSteps(c, req.params.id, body.steps);
  });
  res.json({ ok: true });
}));
learningRouter.post('/learning/procedures/:id/activate', wrap(async (req, res) => {
  const p = await one(`SELECT * FROM ai_procedures WHERE id = $1`, [req.params.id]);
  if (!p) return res.status(404).json({ ok: false, error: 'not found' });
  await tx(async (c) => {
    await c.query(`UPDATE ai_procedures SET status = 'retired', updated_at = $2 WHERE intent_name = $1 AND status = 'active'`, [p.intent_name, nowMs()]);
    await c.query(`UPDATE ai_procedures SET status = 'active', updated_at = $2 WHERE id = $1`, [p.id, nowMs()]);
  });
  await invalidateTenant(currentTenant());
  res.json({ ok: true });
}));

/* ── Message feedback ──────────────────────────────────── */
const LEGACY_FEEDBACK = { like: 'up', dislike: 'down', good: 'up', bad: 'down' };
const FeedbackBody = z.object({
  feedback: z.preprocess((v) => LEGACY_FEEDBACK[v] || v, z.enum(['up', 'down', 'correction'])),
  corrected_intent: z.string().max(64).nullable().optional(),
  corrected_reply: z.string().max(1000).nullable().optional(),
  note: z.string().max(1000).nullable().optional(),
});
/**
 * GET /learning/feedback?rating=down|up|correction|all&channel=&limit=
 * Rated replies for the Review screen: the reply, the customer message before it,
 * the rating and any correction, newest first.
 */
learningRouter.get('/learning/feedback', wrap(async (req, res) => {
  const rating = ['up', 'down', 'correction'].includes(req.query.rating) ? req.query.rating : null;
  const channel = typeof req.query.channel === 'string' && /^[a-z_-]{2,32}$/.test(req.query.channel) ? req.query.channel : null;
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  const rows = await q(
    `SELECT f.id, f.message_id, f.session_id, f.feedback, f.corrected_intent, f.corrected_reply, f.note, f.created_by, f.updated_at,
            m.message AS reply, m.intent, m.meta->'loop'->>'channel' AS channel, m.created_at AS replied_at,
            (SELECT i.message FROM ai_messages i
              WHERE i.session_id = m.session_id AND i.direction = 'in' AND i.created_at <= m.created_at AND i.deleted_at IS NULL
              ORDER BY i.created_at DESC LIMIT 1) AS user_text
       FROM ai_message_feedback f
       JOIN ai_messages m ON m.id = f.message_id
      WHERE ($1::text IS NULL OR f.feedback = $1) AND ($2::text IS NULL OR m.meta->'loop'->>'channel' = $2)
      ORDER BY f.updated_at DESC LIMIT $3`, [rating, channel, limit]);
  res.json({ ok: true, rows });
}));
learningRouter.get('/messages/:id/feedback', wrap(async (req, res) => {
  const message = await one("SELECT id FROM ai_messages WHERE id = $1 AND direction = 'out' AND deleted_at IS NULL", [req.params.id]);
  if (!message) return res.status(404).json({ ok: false, error: 'message not found' });
  const feedback = await one(
    'SELECT feedback, corrected_intent, corrected_reply, note FROM ai_message_feedback WHERE message_id = $1',
    [message.id]);
  res.json({ ok: true, feedback: feedback || null });
}));
learningRouter.post('/messages/:id/feedback', wrap(async (req, res) => {
  const body = FeedbackBody.parse(req.body || {});
  const msg = await one(`SELECT id, session_id, parent_id FROM ai_messages WHERE id = $1 AND direction = 'out' AND deleted_at IS NULL`, [req.params.id]);
  if (!msg) return res.status(404).json({ ok: false, error: 'message not found' });
  const t = nowMs();
  // The memory this reply used, before and after the rating: "what the agent learned".
  const before = await learnedSnapshot(msg.id).catch(() => null);
  const row = await one(
    `INSERT INTO ai_message_feedback (id, message_id, session_id, feedback, corrected_intent, corrected_reply, note, created_by, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9)
     ON CONFLICT (tenant_id, message_id) DO UPDATE SET feedback = EXCLUDED.feedback,
       corrected_intent = CASE WHEN $10 THEN EXCLUDED.corrected_intent ELSE ai_message_feedback.corrected_intent END,
       corrected_reply = CASE WHEN $11 THEN EXCLUDED.corrected_reply ELSE ai_message_feedback.corrected_reply END,
       note = CASE WHEN $12 THEN EXCLUDED.note ELSE ai_message_feedback.note END,
       created_by = EXCLUDED.created_by, updated_at = EXCLUDED.updated_at
     RETURNING id, corrected_intent, corrected_reply, note`,
    [newId('fbk'), msg.id, msg.session_id, body.feedback, body.corrected_intent || null, body.corrected_reply || null,
      body.note || null, who(req), t, body.corrected_intent !== undefined, body.corrected_reply !== undefined, body.note !== undefined]);
  // A thumbs-down on a reply with no correction is a learning signal: keep the customer's message as a proposal.
  let proposalId = null;
  if (body.feedback === 'down' && !row.corrected_intent && !row.corrected_reply && msg.parent_id) {
    const inbound = await one(`SELECT message FROM ai_messages WHERE id = $1`, [msg.parent_id]);
    if (inbound?.message) proposalId = await recordProposal({ utterance: inbound.message, sessionId: msg.session_id, messageId: msg.parent_id, source: 'operator' });
  }
  // A correction is a pick for Review: approving it is what changes the agent's memory.
  const suggestions = [];
  if (body.corrected_intent) {
    const sg = await suggest({ kind: 'intent_example', messageId: msg.id, intent: body.corrected_intent, note: body.note || null, by: who(req) }).catch(() => null);
    if (sg?.id) suggestions.push(sg.id);
  }
  if (body.corrected_reply) {
    const sg = await suggest({ kind: 'reply_correction', messageId: msg.id, intent: body.corrected_intent || undefined, responseText: body.corrected_reply, note: body.note || null, by: who(req) }).catch(() => null);
    if (sg?.id) suggestions.push(sg.id);
  }
  // Mirror onto the message so lists and analytics that read meta.feedback stay in step.
  await q(`UPDATE ai_messages SET meta = COALESCE(meta, '{}'::jsonb) || jsonb_build_object('feedback', $1::text, 'feedback_at', $2::bigint), updated_at = $2 WHERE id = $3`,
    [body.feedback, t, msg.id]).catch(() => {});
  const after = before ? await learnedSnapshot(msg.id).catch(() => null) : null;
  res.status(201).json({ ok: true, id: row.id, proposal_id: proposalId, suggestion_ids: suggestions, learned: before && after ? learnedDiff(before, after) : [],
    annotation: { corrected_intent: row.corrected_intent, corrected_reply: row.corrected_reply, note: row.note } });
}));

/* ── Training suggestions (trainer picks waiting for review) ── */
const SuggestBody = z.object({
  kind: z.enum(KINDS),
  intent: z.string().trim().min(1).max(64).optional(),
  response_text: z.string().trim().max(1200).optional(),
  rejected_texts: z.array(z.string().max(1200)).max(6).optional(),
  note: z.string().max(1000).nullish(),
}).strict();
const ReviewBody = z.object({
  note: z.string().max(1000).nullish(),
  intent: z.string().trim().min(1).max(64).optional(),
  response_text: z.string().trim().min(1).max(1200).optional(),
}).strict();

/** GET /learning/suggestions?status=pending|approved|rejected|all&kind= */
learningRouter.get('/learning/suggestions', wrap(async (req, res) => {
  const status = ['pending', 'approved', 'rejected', 'all'].includes(req.query.status) ? req.query.status : 'pending';
  const kind = KINDS.includes(req.query.kind) ? req.query.kind : null;
  const rows = await listSuggestions({ status, kind, limit: req.query.limit });
  const counts = await one(`SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending FROM ai_training_suggestions`);
  res.json({ ok: true, rows, pending: counts?.pending || 0 });
}));

/** POST /messages/:id/suggestions { kind, intent?, response_text?, rejected_texts?, note? } */
learningRouter.post('/messages/:id/suggestions', wrap(async (req, res) => {
  const body = SuggestBody.parse(req.body || {});
  if (await isExcluded(req.params.id)) return res.status(409).json({ ok: false, error: 'this turn is removed from learning' });
  const row = await suggest({ kind: body.kind, messageId: req.params.id, intent: body.intent, responseText: body.response_text,
    rejectedTexts: body.rejected_texts, note: body.note || null, by: who(req) });
  if (row?.error) return res.status(row.error === 'reply not found' ? 404 : 400).json({ ok: false, error: row.error });
  res.status(201).json({ ok: true, suggestion: row });
}));

learningRouter.post('/learning/suggestions/:id/approve', wrap(async (req, res) => {
  const body = ReviewBody.parse(req.body || {});
  const out = await approveSuggestion(req.params.id, { by: who(req), note: body.note || null, edits: { intent: body.intent, response_text: body.response_text } });
  if (out.error) return res.status(out.status || 400).json({ ok: false, error: out.error });
  res.json({ ok: true, ...out });
}));

learningRouter.post('/learning/suggestions/:id/reject', wrap(async (req, res) => {
  const body = ReviewBody.parse(req.body || {});
  const row = await rejectSuggestion(req.params.id, { by: who(req), note: body.note || null });
  if (!row) return res.status(404).json({ ok: false, error: 'no pending suggestion with that id' });
  res.json({ ok: true, suggestion: row });
}));

/** POST /learning/suggestions/bulk { ids: [], action: 'approve' | 'reject' } */
learningRouter.post('/learning/suggestions/bulk', wrap(async (req, res) => {
  const body = z.object({ ids: z.array(z.string().max(80)).min(1).max(100), action: z.enum(['approve', 'reject']) }).strict().parse(req.body || {});
  const results = [];
  for (const id of body.ids) {
    if (body.action === 'reject') {
      const row = await rejectSuggestion(id, { by: who(req) });
      results.push({ id, ok: Boolean(row) });
    } else {
      const out = await approveSuggestion(id, { by: who(req) }).catch((e) => ({ error: e.message }));
      results.push({ id, ok: !out.error, error: out.error || undefined, learned: out.learned });
    }
  }
  res.json({ ok: true, results });
}));
