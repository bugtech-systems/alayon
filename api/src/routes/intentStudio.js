// src/routes/intentStudio.js
// What the Studio Intents screen and proposal review need on top of /intents:
//   POST /intents/check                                 check a form without saving (editors)
//   POST /learning/proposals/:id/draft                  model drafts a complete intent (editors)
//   POST /learning/intents/:name/versions/:id/restore   put an intent back to any saved version (owners, managers)
// The intent shape and its checks live in intents/draft.js.
import { Router } from 'express';
import { config } from '../config.js';
import { q, one } from '../db.js';
import { generate } from '../ollama.js';
import { listToolSpecs } from '../tools/index.js';
import { resolveModels } from '../langchain/models.js';
import { checkIntent, draftIntentFromProposal } from '../intents/draft.js';
import { restoreVersion } from '../learning/activate.js';

export const intentStudioRouter = Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const who = (req) => req.user?.username || req.user?.id || 'unknown';

/** POS tools an intent may call (learning tools are the agent's own, not the store's). */
export function intentTools() {
  const out = new Map();
  for (const t of listToolSpecs()) {
    if (t.learning) continue;
    const args = Array.isArray(t.args) ? Object.fromEntries(t.args.map((a) => [a, 'string'])) : (t.args || {});
    const required = Array.isArray(t.required_args) ? t.required_args : (t.mutating ? Object.keys(args) : []);
    out.set(t.name, { name: t.name, description: t.description || '', mutating: !!t.mutating, args, required_args: required });
  }
  return out;
}

async function storeIntents() {
  return q(`SELECT name, scope, description FROM ai_intents WHERE deleted_at IS NULL ORDER BY name`);
}

/* The model call, swappable in tests. */
let draftLlm = async ({ system, prompt }) => {
  // The store's compose model; a store without registered models uses its default model,
  // then the server's compose model (an empty name makes Ollama answer 404).
  const settings = await one(`SELECT * FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`).catch(() => null);
  const { compose } = await resolveModels({ settings: settings || {} });
  const model = compose?.model_name || settings?.default_model || config.composeModel || config.ollama.chatModel;
  const out = await generate({ model, system, prompt, temperature: 0.2, format: 'json', options: { num_predict: 1800 } });
  return { text: out.text, model };
};
export function setDraftLlm(fn) { draftLlm = fn; }

intentStudioRouter.post('/intents/check', wrap(async (req, res) => {
  const { editing = null, ...draft } = req.body || {};
  // An intent already in the catalog may be taught by Memory rows rather than its own examples.
  const name = typeof draft.name === 'string' ? draft.name : null;
  const trained = name
    ? Number((await one(`SELECT count(*)::int AS n FROM ai_training WHERE intent = $1 AND is_active AND deleted_at IS NULL`, [name]))?.n || 0)
    : 0;
  const result = checkIntent(draft, { tools: intentTools(), intents: await storeIntents(), editing, trained });
  res.json({ ok: true, valid: result.ok, draft: result.draft, checks: result.checks });
}));

intentStudioRouter.post('/learning/proposals/:id/draft', wrap(async (req, res) => {
  const p = await one(`SELECT * FROM ai_intent_proposals WHERE id = $1`, [req.params.id]);
  if (!p) return res.status(404).json({ ok: false, error: 'proposal not found' });
  const cluster = p.cluster_id
    ? await q(`SELECT utterance FROM ai_intent_proposals WHERE cluster_id = $1 ORDER BY created_at`, [p.cluster_id])
    : [{ utterance: p.utterance }];
  const utterances = [...new Set(cluster.map((r) => String(r.utterance || '').trim()).filter(Boolean))];
  const out = await draftIntentFromProposal({
    utterances, suggestedName: p.suggested_name, tools: intentTools(), intents: await storeIntents(), llm: draftLlm,
  });
  // Keep the draft on the proposal so the review screen reopens it without another model call.
  const saved = { draft: out.draft, checks: out.checks, model: out.model, drafted_by: out.drafted_by, by: who(req), at: Date.now() };
  await q(`UPDATE ai_intent_proposals SET suggested = COALESCE(suggested, '{}'::jsonb) || jsonb_build_object('intent_draft', $2::jsonb), updated_at = $3
            WHERE cluster_id IS NOT DISTINCT FROM $1 AND (id = $4 OR cluster_id IS NOT NULL)`,
    [p.cluster_id, JSON.stringify(saved), Date.now(), p.id]);
  res.json({ ok: true, valid: out.ok, draft: out.draft, checks: out.checks, model: out.model, drafted_by: out.drafted_by, ms: out.ms, utterances });
}));

intentStudioRouter.post('/learning/intents/:name/versions/:id/restore', wrap(async (req, res) => {
  const out = await restoreVersion(req.params.name, req.params.id, { reviewer: who(req) });
  res.status(out.status || 200).json(out);
}));
