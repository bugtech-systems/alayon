import { Router } from 'express';
import { pool } from '../db.js';
import { config } from '../config.js';
import { listModels } from '../ollama.js';
import { posHealth } from '../pos/client.js';

export const healthRouter = Router();

healthRouter.get('/health', async (_req, res) => {
  const out = { ok: true, model: config.composeModel, embed: config.embedModel, db: false, ollama: false, pos: { enabled: false } };
  try { await pool.query('SELECT 1'); out.db = true; } catch {}
  try { const m = await listModels(); out.ollama = m.length > 0; out.model_count = m.length; } catch {}
  out.pos = await posHealth();
  out.ok = out.db && out.ollama && (!out.pos.enabled || out.pos.ok);
  res.json(out);
});
