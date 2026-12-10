// src/routes/simulate.js
// Review › Simulate (src/evals/simulate.js): replay customer messages in each AI mode.
//   POST /api/review/simulate          { session_id? , messages?: [{ text, expect_intent? }], modes?, label? }
//                                      → 202 { run_id }; runs in the background
//   GET  /api/review/simulations       recent runs (summary only)
//   GET  /api/review/simulations/:id   one run with every turn
// Owners, managers and trainers. A simulation never answers a confirmation, so it never
// writes to the POS.
import { Router } from 'express';
import { z } from 'zod';
import { q, one } from '../db.js';
import { startSimulation, scriptFromSession, MODES, MAX_MESSAGES } from '../evals/simulate.js';

export const simulateRouter = Router();

const TRAINERS = ['owner', 'manager', 'trainer'];
const trainerOnly = (req, res) => {
  if (TRAINERS.includes(req.user?.role)) return false;
  res.status(403).json({ ok: false, error: 'forbidden' });
  return true;
};
const zerr = (res, e) => res.status(400).json({ ok: false, error: e.issues?.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') || e.message });

const Body = z.object({
  session_id: z.string().trim().min(1).max(120).optional(),
  messages: z.array(z.object({
    text: z.string().trim().min(1).max(1000),
    expect_intent: z.string().trim().max(64).nullish(),
  }).strict()).max(MAX_MESSAGES).optional(),
  modes: z.array(z.enum(Object.keys(MODES))).min(1).max(3).optional(),
  label: z.string().max(120).optional(),
}).strict();

simulateRouter.post('/review/simulate', async (req, res, next) => {
  try {
    if (trainerOnly(req, res)) return;
    const parsed = Body.safeParse(req.body || {});
    if (!parsed.success) return zerr(res, parsed.error);
    const b = parsed.data;
    const replays = [];
    if (b.session_id) {
      const messages = await scriptFromSession(b.session_id);
      if (!messages) return res.status(404).json({ ok: false, error: 'session not found in this store' });
      if (!messages.length) return res.status(400).json({ ok: false, error: 'that session has no customer messages' });
      replays.push({ title: `Replay of ${b.session_id}`, source_session_id: b.session_id, messages });
    }
    if (b.messages?.length) replays.push({ title: 'What-if messages', messages: b.messages });
    if (!replays.length) return res.status(400).json({ ok: false, error: 'send session_id or messages' });
    const out = await startSimulation({ replays, modes: b.modes, label: b.label || null, actor: req.user?.username || req.user?.id });
    res.status(202).json({ ok: true, run_id: out.runId, runs: out.runs });
  } catch (e) {
    if (e.status === 409) return res.status(409).json({ ok: false, error: e.message });
    if (/nothing to simulate|pick at least one mode/.test(e.message)) return res.status(400).json({ ok: false, error: e.message });
    next(e);
  }
});

const runRow = (r) => ({ ...r, started_at: Number(r.started_at), finished_at: r.finished_at ? Number(r.finished_at) : null });

simulateRouter.get('/review/simulations', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    const rows = await q(`SELECT id, status, label, created_by, options, summary, error, started_at, finished_at
                            FROM ai_eval_runs WHERE kind = 'simulation' ORDER BY created_at DESC LIMIT $1`, [limit]);
    res.json({ ok: true, runs: rows.map(runRow) });
  } catch (e) { next(e); }
});

simulateRouter.get('/review/simulations/:id', async (req, res, next) => {
  try {
    const run = await one(`SELECT * FROM ai_eval_runs WHERE id = $1 AND kind = 'simulation'`, [req.params.id]);
    if (!run) return res.status(404).json({ ok: false, error: 'simulation not found' });
    res.json({ ok: true, run: runRow(run) });
  } catch (e) { next(e); }
});
