// src/routes/scenarios.js
// Real-world scenario runs for the current store (see src/evals/scenarios.js).
//   GET  /api/scenarios                 the scenario catalogue
//   POST /api/scenarios/run             { ids?, categories?, label? } → { run_id } (runs in the background)
//   GET  /api/scenarios/runs            recent runs (summary only)
//   GET  /api/scenarios/runs/:id        one run with every turn and check
//   GET  /api/scenarios/runs/:id/report.md  the run as a Markdown report
// Store scenarios with goals (src/evals/simulate.js):
//   GET/POST /api/scenarios/custom, PATCH/DELETE /api/scenarios/custom/:id
//   POST /api/scenarios/templates/:id/copy       a file scenario copied into this store
//   GET/POST /api/scenarios/personas, PATCH/DELETE /api/scenarios/personas/:id
//   POST /api/scenarios/simulate                 { scenario_ids? | scenario?, modes? } → { run_id }
//   GET  /api/scenarios/simulations, /api/scenarios/simulations/:id
import { Router } from 'express';
import { z } from 'zod';
import { q, one, newId, nowMs } from '../db.js';
import { loadScenarios, startScenarioRun, renderMarkdown } from '../evals/scenarios.js';
import { startSimulation, scenarioFromTemplate, MODES, MAX_TURNS } from '../evals/simulate.js';

export const scenariosRouter = Router();

scenariosRouter.get('/scenarios', (_req, res) => {
  const list = loadScenarios().map((s) => ({
    id: s.id, title: s.title, category: s.category, description: s.description || null,
    requires: s.requires || [], turns: (s.turns || []).map((t) => t.user), verify: (s.verify || []).map((v) => v.check),
    writes: (s.turns || []).some((t) => t.expect?.write_ok) || (s.verify || []).some((v) => v.check !== 'no_new_order'),
  }));
  res.json({ ok: true, scenarios: list });
});

scenariosRouter.post('/scenarios/run', async (req, res, next) => {
  try {
    if (!['owner', 'manager', 'trainer'].includes(req.user?.role)) return res.status(403).json({ ok: false, error: 'forbidden' });
    const body = z.object({
      ids: z.array(z.string()).max(100).optional(),
      categories: z.array(z.string()).max(20).optional(),
      label: z.string().max(120).optional(),
    }).parse(req.body || {});
    const out = await startScenarioRun({ ...body, actor: req.user.id, background: true });
    res.status(202).json({ ok: true, run_id: out.runId, scenarios: out.scenarios });
  } catch (e) {
    if (e.status === 409) return res.status(409).json({ ok: false, error: e.message });
    if (/no scenarios match|POS integration is off/.test(e.message)) return res.status(400).json({ ok: false, error: e.message });
    next(e);
  }
});

scenariosRouter.get('/scenarios/runs', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    const rows = await q(`SELECT id, status, label, created_by, summary, error, started_at, finished_at
                            FROM ai_eval_runs WHERE kind = 'scenarios' ORDER BY created_at DESC LIMIT ${limit}`);
    res.json({ ok: true, runs: rows.map((r) => ({ ...r, started_at: Number(r.started_at), finished_at: r.finished_at ? Number(r.finished_at) : null })) });
  } catch (e) { next(e); }
});

scenariosRouter.get('/scenarios/runs/:id', async (req, res, next) => {
  try {
    const run = await one(`SELECT * FROM ai_eval_runs WHERE id = $1 AND kind = 'scenarios'`, [req.params.id]);
    if (!run) return res.status(404).json({ ok: false, error: 'run not found' });
    res.json({ ok: true, run: { ...run, started_at: Number(run.started_at), finished_at: run.finished_at ? Number(run.finished_at) : null } });
  } catch (e) { next(e); }
});

scenariosRouter.get('/scenarios/runs/:id/report.md', async (req, res, next) => {
  try {
    const run = await one(`SELECT * FROM ai_eval_runs WHERE id = $1 AND kind = 'scenarios'`, [req.params.id]);
    if (!run) return res.status(404).json({ ok: false, error: 'run not found' });
    res.setHeader('content-type', 'text/markdown; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="scenario-report-${run.id}.md"`);
    res.send(renderMarkdown(run));
  } catch (e) { next(e); }
});

/* ── Store scenarios, personas and goal simulations ─────────────────────── */
const TRAINERS = ['owner', 'manager', 'trainer'];
const trainerOnly = (req, res) => {
  if (TRAINERS.includes(req.user?.role)) return false;
  res.status(403).json({ ok: false, error: 'forbidden' });
  return true;
};
const ModeList = z.array(z.enum(Object.keys(MODES))).min(1).max(3);
const slotName = z.string().trim().min(1).max(64).regex(/^[a-z0-9_]+$/i, 'slot names are letters, digits and _');
const Goal = z.object({
  reach_intent: z.string().trim().min(1).max(64).nullish(),
  reach_awaiting: z.literal('confirmation').nullish(),
  with_slots: z.record(slotName, z.union([z.string().max(200), z.number()])).optional(),
  tool: z.string().trim().max(64).nullish(),
  reply_includes: z.array(z.string().trim().min(1).max(120)).max(8).optional(),
  max_turns: z.number().int().min(1).max(MAX_TURNS).optional(),
}).strict().refine((g) => g.reach_intent || g.reach_awaiting, { message: 'a goal needs reach_intent or reach_awaiting' });
const Turn = z.union([
  z.string().trim().min(1).max(600),
  z.object({ user: z.string().trim().min(1).max(600), expect: z.record(z.string(), z.any()).optional(), soft: z.record(z.string(), z.any()).optional() }).strict(),
]);
const Scenario = z.object({
  title: z.string().trim().min(1).max(160),
  category: z.string().trim().max(40).optional(),
  description: z.string().max(1000).nullish(),
  persona_id: z.string().max(80).nullish(),
  turns: z.array(Turn).min(1).max(20),
  goal: Goal,
  modes: ModeList.optional(),
}).strict();
const Persona = z.object({
  label: z.string().trim().min(1).max(120),
  contact_number: z.string().trim().max(32).nullish(),
  answers: z.record(slotName, z.union([z.string().max(200), z.number()])).default({}),
  note: z.string().max(500).nullish(),
}).strict();

const scenarioRow = (r) => r && ({ ...r, created_at: Number(r.created_at), updated_at: Number(r.updated_at) });
const SC_COLS = 'id, title, category, description, persona_id, turns, goal, modes, template_id, created_by, created_at, updated_at';
const PE_COLS = 'id, label, contact_number, answers, note, created_by, created_at, updated_at';
const zerr = (res, e) => res.status(400).json({ ok: false, error: e.issues?.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') || e.message });

scenariosRouter.get('/scenarios/custom', async (_req, res, next) => {
  try {
    const rows = await q(`SELECT ${SC_COLS} FROM ai_scenarios WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT 500`);
    res.json({ ok: true, scenarios: rows.map(scenarioRow) });
  } catch (e) { next(e); }
});

async function insertScenario(sc, by) {
  const t = nowMs();
  return scenarioRow(await one(
    `INSERT INTO ai_scenarios (id, title, category, description, persona_id, turns, goal, modes, template_id, created_by, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::text[],$9,$10,$11,$11) RETURNING ${SC_COLS}`,
    [newId('scn'), sc.title, sc.category || 'custom', sc.description || null, sc.persona_id || null,
      JSON.stringify(sc.turns), JSON.stringify(sc.goal), sc.modes || Object.keys(MODES), sc.template_id || null, by, t]));
}

scenariosRouter.post('/scenarios/custom', async (req, res, next) => {
  try {
    if (trainerOnly(req, res)) return;
    const parsed = Scenario.safeParse(req.body || {});
    if (!parsed.success) return zerr(res, parsed.error);
    res.status(201).json({ ok: true, scenario: await insertScenario(parsed.data, req.user?.username || req.user?.id) });
  } catch (e) { next(e); }
});

scenariosRouter.patch('/scenarios/custom/:id', async (req, res, next) => {
  try {
    if (trainerOnly(req, res)) return;
    const parsed = Scenario.partial().strict().safeParse(req.body || {});
    if (!parsed.success) return zerr(res, parsed.error);
    const cur = await one(`SELECT ${SC_COLS} FROM ai_scenarios WHERE id = $1 AND deleted_at IS NULL`, [req.params.id]);
    if (!cur) return res.status(404).json({ ok: false, error: 'scenario not found' });
    const m = { ...cur, ...parsed.data };
    const row = await one(
      `UPDATE ai_scenarios SET title = $2, category = $3, description = $4, persona_id = $5, turns = $6::jsonb, goal = $7::jsonb,
              modes = $8::text[], updated_at = $9 WHERE id = $1 RETURNING ${SC_COLS}`,
      [cur.id, m.title, m.category, m.description, m.persona_id || null, JSON.stringify(m.turns), JSON.stringify(m.goal), m.modes, nowMs()]);
    res.json({ ok: true, scenario: scenarioRow(row) });
  } catch (e) { next(e); }
});

scenariosRouter.delete('/scenarios/custom/:id', async (req, res, next) => {
  try {
    if (trainerOnly(req, res)) return;
    const row = await one(`UPDATE ai_scenarios SET deleted_at = $2, updated_at = $2 WHERE id = $1 AND deleted_at IS NULL RETURNING id`, [req.params.id, nowMs()]);
    if (!row) return res.status(404).json({ ok: false, error: 'scenario not found' });
    res.json({ ok: true, id: row.id });
  } catch (e) { next(e); }
});

scenariosRouter.post('/scenarios/templates/:id/copy', async (req, res, next) => {
  try {
    if (trainerOnly(req, res)) return;
    const t = loadScenarios().find((s) => s.id === req.params.id);
    if (!t) return res.status(404).json({ ok: false, error: 'template not found' });
    const sc = scenarioFromTemplate(t);
    if (!sc.goal.reach_intent && !sc.goal.reach_awaiting) return res.status(400).json({ ok: false, error: 'this template has no intent to aim for; create the scenario by hand' });
    res.status(201).json({ ok: true, scenario: await insertScenario(sc, req.user?.username || req.user?.id) });
  } catch (e) { next(e); }
});

scenariosRouter.get('/scenarios/personas', async (_req, res, next) => {
  try {
    const rows = await q(`SELECT ${PE_COLS} FROM ai_personas WHERE deleted_at IS NULL ORDER BY label LIMIT 500`);
    res.json({ ok: true, personas: rows.map(scenarioRow) });
  } catch (e) { next(e); }
});

scenariosRouter.post('/scenarios/personas', async (req, res, next) => {
  try {
    if (trainerOnly(req, res)) return;
    const parsed = Persona.safeParse(req.body || {});
    if (!parsed.success) return zerr(res, parsed.error);
    const p = parsed.data; const t = nowMs();
    const row = await one(
      `INSERT INTO ai_personas (id, label, contact_number, answers, note, created_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$7) RETURNING ${PE_COLS}`,
      [newId('per'), p.label, p.contact_number || null, JSON.stringify(p.answers), p.note || null, req.user?.username || req.user?.id, t]);
    res.status(201).json({ ok: true, persona: scenarioRow(row) });
  } catch (e) { next(e); }
});

scenariosRouter.patch('/scenarios/personas/:id', async (req, res, next) => {
  try {
    if (trainerOnly(req, res)) return;
    const parsed = Persona.partial().strict().safeParse(req.body || {});
    if (!parsed.success) return zerr(res, parsed.error);
    const cur = await one(`SELECT ${PE_COLS} FROM ai_personas WHERE id = $1 AND deleted_at IS NULL`, [req.params.id]);
    if (!cur) return res.status(404).json({ ok: false, error: 'persona not found' });
    const m = { ...cur, ...parsed.data };
    const row = await one(
      `UPDATE ai_personas SET label = $2, contact_number = $3, answers = $4::jsonb, note = $5, updated_at = $6 WHERE id = $1 RETURNING ${PE_COLS}`,
      [cur.id, m.label, m.contact_number || null, JSON.stringify(m.answers || {}), m.note || null, nowMs()]);
    res.json({ ok: true, persona: scenarioRow(row) });
  } catch (e) { next(e); }
});

scenariosRouter.delete('/scenarios/personas/:id', async (req, res, next) => {
  try {
    if (trainerOnly(req, res)) return;
    const row = await one(`UPDATE ai_personas SET deleted_at = $2, updated_at = $2 WHERE id = $1 AND deleted_at IS NULL RETURNING id`, [req.params.id, nowMs()]);
    if (!row) return res.status(404).json({ ok: false, error: 'persona not found' });
    res.json({ ok: true, id: row.id });
  } catch (e) { next(e); }
});

scenariosRouter.post('/scenarios/simulate', async (req, res, next) => {
  try {
    if (trainerOnly(req, res)) return;
    const parsed = z.object({
      scenario_ids: z.array(z.string().max(80)).max(50).optional(),
      scenario: Scenario.extend({ persona: Persona.optional() }).optional(),
      modes: ModeList.optional(),
      label: z.string().max(120).optional(),
    }).strict().safeParse(req.body || {});
    if (!parsed.success) return zerr(res, parsed.error);
    const b = parsed.data;
    let list = [];
    if (b.scenario_ids?.length) {
      const rows = await q(`SELECT ${SC_COLS} FROM ai_scenarios WHERE id = ANY($1::text[]) AND deleted_at IS NULL`, [b.scenario_ids]);
      if (rows.length !== b.scenario_ids.length) return res.status(404).json({ ok: false, error: 'a scenario was not found in this store' });
      list = rows;
    }
    if (b.scenario) list.push(b.scenario);
    if (!list.length) return res.status(400).json({ ok: false, error: 'send scenario_ids or a scenario' });
    const out = await startSimulation({ scenarios: list, modes: b.modes, label: b.label || null, actor: req.user?.username || req.user?.id });
    res.status(202).json({ ok: true, run_id: out.runId, runs: out.runs });
  } catch (e) {
    if (e.status === 409) return res.status(409).json({ ok: false, error: e.message });
    if (/no scenarios|pick at least one mode/.test(e.message)) return res.status(400).json({ ok: false, error: e.message });
    next(e);
  }
});

const runRow = (r) => ({ ...r, started_at: Number(r.started_at), finished_at: r.finished_at ? Number(r.finished_at) : null });

scenariosRouter.get('/scenarios/simulations', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    const rows = await q(`SELECT id, status, label, created_by, options, summary, error, started_at, finished_at
                            FROM ai_eval_runs WHERE kind = 'simulation' ORDER BY created_at DESC LIMIT $1`, [limit]);
    res.json({ ok: true, runs: rows.map(runRow) });
  } catch (e) { next(e); }
});

scenariosRouter.get('/scenarios/simulations/:id', async (req, res, next) => {
  try {
    const run = await one(`SELECT * FROM ai_eval_runs WHERE id = $1 AND kind = 'simulation'`, [req.params.id]);
    if (!run) return res.status(404).json({ ok: false, error: 'simulation not found' });
    res.json({ ok: true, run: runRow(run) });
  } catch (e) { next(e); }
});
