// Review: one inbox (Studio v2 §7).
//   GET  /review/inbox?source=&status=           every item waiting for review, one shape
//   GET  /review/sessions                         recent conversations, with turns removed from learning
//   GET  /review/sessions/:id/turns               a conversation's turns, each included or removed
//   POST /review/turns/:id/exclude {excluded}     remove one turn from learning, or put it back
//   POST /review/sessions/:id/exclude {excluded}  the same for a whole conversation
//   POST /review/items/done {ids, done}           mark inbox items done (they leave the open list), or open again
//   POST /review/propose {message_ids}            ask the model what to learn from chosen turns
//   POST /review/proposals/:id/draft              draft (or redraft) a proposal: intent, procedure, template
//   POST /review/proposals/:id/learned-as         the model restates what approving it teaches
// Trainers, managers and owners. Approving stays POST /learning/proposals/:id/approve (owners, managers).
import { Router } from 'express';
import { z } from 'zod';
import { q, one, nowMs } from '../db.js';
import { inbox, SOURCES, STATUSES, sessionTurns, recentSessions, excludeTurn, excludeSession, setDone } from '../learning/inbox.js';
import { recordProposal } from '../learning/proposals.js';
import { draftTrainingProposal } from '../learning/propose.js';
import { learnedAs } from '../learning/learnedAs.js';
import { Procedure, issues } from '../memory/schemas.js';

export const reviewRouter = Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const who = (req) => req.user?.username || req.user?.id || 'unknown';
const WRITERS = new Set(['owner', 'manager', 'admin', 'trainer']);
const canWork = (req, res) => {
  if (WRITERS.has(req.user?.role)) return true;
  res.status(403).json({ ok: false, error: 'forbidden' });
  return false;
};

reviewRouter.get('/review/inbox', wrap(async (req, res) => {
  const source = SOURCES.includes(req.query.source) ? req.query.source : null;
  const status = req.query.status === 'all' ? null : STATUSES.includes(req.query.status) ? req.query.status : 'open';
  res.json({ ok: true, ...(await inbox({ source, status, limit: req.query.limit })) });
}));

reviewRouter.get('/review/sessions', wrap(async (req, res) => {
  const channel = /^[a-z_]{2,30}$/.test(String(req.query.channel || '')) ? String(req.query.channel) : null;
  const rows = await recentSessions({ limit: req.query.limit, channel });
  res.json({ ok: true, rows: rows.map((r) => ({ ...r, started_at: Number(r.started_at), last_at: Number(r.last_at) })) });
}));

reviewRouter.get('/review/sessions/:id/turns', wrap(async (req, res) => {
  res.json({ ok: true, turns: await sessionTurns(req.params.id) });
}));

const ExcludeBody = z.object({ excluded: z.boolean().default(true), reason: z.string().trim().max(200).optional() });

const DoneBody = z.object({ ids: z.array(z.string().max(160)).min(1).max(500), done: z.boolean().default(true) }).strict();

/** POST /review/items/done { ids, done } — mark inbox items done (they leave the open list) or open again. */
reviewRouter.post('/review/items/done', wrap(async (req, res) => {
  if (!canWork(req, res)) return;
  const b = DoneBody.parse(req.body || {});
  res.json({ ok: true, ...(await setDone(b.ids, { done: b.done, by: who(req) })) });
}));

reviewRouter.post('/review/turns/:id/exclude', wrap(async (req, res) => {
  if (!canWork(req, res)) return;
  const b = ExcludeBody.parse(req.body || {});
  const out = await excludeTurn(req.params.id, { excluded: b.excluded, reason: b.reason || null, by: who(req) });
  res.status(out.status || 200).json(out);
}));

reviewRouter.post('/review/sessions/:id/exclude', wrap(async (req, res) => {
  if (!canWork(req, res)) return;
  const b = ExcludeBody.parse(req.body || {});
  const out = await excludeSession(req.params.id, { excluded: b.excluded, reason: b.reason || null, by: who(req) });
  res.status(out.status || 200).json(out);
}));

/** From chosen turns, a proposal the model drafts, citing them as evidence (§7.2). */
reviewRouter.post('/review/propose', wrap(async (req, res) => {
  if (!canWork(req, res)) return;
  const { message_ids: ids } = z.object({ message_ids: z.array(z.string().min(1)).min(1).max(20) }).parse(req.body || {});
  const rows = await q(
    `SELECT DISTINCT ON (COALESCE(i.id, m.id)) COALESCE(i.id, m.id) AS id, COALESCE(i.message, m.message) AS message,
            m.session_id, m.created_at
       FROM ai_messages m LEFT JOIN ai_messages i ON i.id = m.parent_id AND m.direction = 'out'
      WHERE m.id = ANY($1::text[]) AND m.deleted_at IS NULL
      ORDER BY COALESCE(i.id, m.id), m.created_at`, [ids]);
  const customer = rows.filter((r) => r.message).sort((a, b) => Number(a.created_at) - Number(b.created_at));
  if (!customer.length) return res.status(404).json({ ok: false, error: 'no customer messages among those turns' });
  const id = await recordProposal({
    utterance: customer.map((r) => r.message).join(' / ').slice(0, 1000),
    sessionId: customer[0].session_id, messageId: customer[0].id, source: 'operator',
  });
  if (!id) return res.status(409).json({ ok: false, error: 'those turns are removed from learning, or the same message was rejected in the last 30 days' });
  const drafted = await draftTrainingProposal(id, { by: who(req) });
  if (drafted?.proposal) {
    drafted.proposal.evidence = { session_id: customer[0].session_id, message_ids: customer.map((r) => r.id) };
    await q(`UPDATE ai_intent_proposals SET suggested = jsonb_set(suggested, '{proposal,evidence}', $2::jsonb), updated_at = $3 WHERE id = $1`,
      [id, JSON.stringify(drafted.proposal.evidence), nowMs()]);
  }
  res.status(201).json({ ok: true, id, ...drafted });
}));

reviewRouter.post('/review/proposals/:id/draft', wrap(async (req, res) => {
  if (!canWork(req, res)) return;
  const p = await one(`SELECT id FROM ai_intent_proposals WHERE id = $1`, [req.params.id]);
  if (!p) return res.status(404).json({ ok: false, error: 'proposal not found' });
  // Redrafting replaces the earlier draft.
  await q(`UPDATE ai_intent_proposals SET suggested = COALESCE(suggested, '{}'::jsonb) - 'proposal' WHERE id = $1`, [p.id]);
  const drafted = await draftTrainingProposal(p.id, { by: who(req) });
  res.json({ ok: true, ...drafted });
}));

const LearnedBody = z.object({ form: z.record(z.string(), z.any()).default({}), procedure: z.any().optional() });

reviewRouter.post('/review/proposals/:id/learned-as', wrap(async (req, res) => {
  if (!canWork(req, res)) return;
  const p = await one(`SELECT id, suggested FROM ai_intent_proposals WHERE id = $1`, [req.params.id]);
  if (!p) return res.status(404).json({ ok: false, error: 'proposal not found' });
  const body = LearnedBody.parse(req.body || {});
  const form = Object.keys(body.form).length ? body.form : (p.suggested?.intent_draft?.draft || {});
  let procedure = body.procedure ?? p.suggested?.proposal?.procedure ?? null;
  if (procedure) {
    const parsed = Procedure.safeParse({ ...procedure, intent: form.name || procedure.intent });
    if (!parsed.success) return res.status(400).json({ ok: false, error: 'the procedure has errors', issues: issues(parsed.error) });
    procedure = parsed.data;
  }
  const out = await learnedAs({ form, procedure });
  res.json({ ok: true, ...out });
}));
