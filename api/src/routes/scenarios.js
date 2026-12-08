// src/routes/scenarios.js
// Real-world scenario runs for the current store (see src/evals/scenarios.js).
//   GET  /api/scenarios                 the scenario catalogue
//   POST /api/scenarios/run             { ids?, categories?, label? } → { run_id } (runs in the background)
//   GET  /api/scenarios/runs            recent runs (summary only)
//   GET  /api/scenarios/runs/:id        one run with every turn and check
//   GET  /api/scenarios/runs/:id/report.md  the run as a Markdown report
import { Router } from 'express';
import { z } from 'zod';
import { q, one } from '../db.js';
import { loadScenarios, startScenarioRun, renderMarkdown } from '../evals/scenarios.js';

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
