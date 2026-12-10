// Models by pipeline role (Studio v2 §8): one picker per role, a Test per row, and each role's
// median latency over the store's last 100 turns. Picking a model installed on the store's AI
// server registers it in ai_models by its tag, so no per-model editing is needed.
import { Router } from 'express';
import { q, one, nowMs, currentTenant } from '../db.js';
import { listModels, show, generate } from '../ollama.js';
import { cached } from '../runtime/cache.js';
import { id } from '../utils/ids.js';
import { config } from '../config.js';
import { resolveModels } from '../langchain/models.js';
import { normalizeRuntimeSettings } from '../langchain/runtimeSettings.js';
import { turnSqlFor } from '../turns/turnRecord.js';

const S = turnSqlFor('ai_messages');

export const modelRolesRouter = Router();

/** The roles in pipeline order. `timing` is the meta.loop.timings key the role spends. */
export const MODEL_ROLES = [
  { key: 'classify', setting: 'classify_model', label: 'Classify', stage: 'Understand: picks the intent', timing: 'classify', empty: 'Server default' },
  { key: 'extract', setting: 'extract_model', label: 'Extract', stage: 'Understand: reads slot values', timing: 'extract', empty: 'Same as Classify' },
  { key: 'agent', setting: 'agent_model', label: 'Agent', stage: 'Process: calls tools', timing: 'agent', empty: 'Same as Compose', needs_tools: true },
  { key: 'compose', setting: 'compose_model', label: 'Compose', stage: 'Respond: writes the reply', timing: 'compose', empty: 'Server default' },
  { key: 'embed', setting: 'embed_model', label: 'Embeddings', stage: 'Retrieval: turns memory into vectors', timing: 'retrieve', empty: 'Server default', owner_only: true },
];
const ROLE = new Map(MODEL_ROLES.map((r) => [r.key, r]));
const isEmbedTag = (name) => /embed/i.test(String(name || ''));

/** Whether a model can call tools: Ollama's capabilities, else its template mentions tools. */
async function toolCalling(tag) {
  try {
    const info = await show(tag);
    if (Array.isArray(info?.capabilities)) return info.capabilities.includes('tools');
    return /\.Tools\b/.test(String(info?.template || '')) ? true : null;
  } catch {
    return null;
  }
}

async function installedModels() {
  const tenant = currentTenant() || 'system';
  return cached(tenant, 'model-roles:installed', 600, async () => {
    const tags = await listModels();
    const chatTags = tags.map((t) => t.name).filter((n) => n && !isEmbedTag(n)).slice(0, 24);
    const caps = await Promise.all(chatTags.map((n) => toolCalling(n)));
    const tools = Object.fromEntries(chatTags.map((n, i) => [n, caps[i]]));
    return tags.map((t) => ({ name: t.name, size: t.size ?? null, tool_calling: tools[t.name] ?? null }));
  });
}

function settingValue(row, key) {
  const meta = row?.metadata && typeof row.metadata === 'object' ? row.metadata : {};
  return row?.[key] ?? meta[key] ?? null;
}

/** The model each role actually runs on, empty roles included (registry name and tag). */
async function effectiveModels(settingsRow) {
  const settings = normalizeRuntimeSettings(settingsRow || {}, config);
  const m = await resolveModels({ settings });
  // With no registry row the pipeline sends the server's configured tag (config.classifyModel).
  const pick = (row, tag) => (row ? { name: row.name, tag: row.model_name || row.name } : tag ? { name: tag, tag } : null);
  const classify = pick(m.classify, config.classifyModel);
  const compose = pick(m.compose, config.composeModel);
  const embed = settings.embed_model || config.embedModel || null;
  return {
    classify,
    extract: pick(m.extract) || classify,
    agent: pick(m.agent) || compose,
    compose,
    embed: embed ? { name: embed, tag: embed } : null,
  };
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return Math.round(s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2);
};

/** Median milliseconds each role spent over the store's last 100 turns. */
async function roleLatency() {
  const rows = await q(
    `SELECT ${S.timings} AS t FROM ai_messages
      WHERE direction = 'out' AND deleted_at IS NULL AND ${S.timings} IS NOT NULL
      ORDER BY created_at DESC LIMIT 100`,
  );
  const out = {};
  for (const role of MODEL_ROLES) {
    const xs = rows.map((r) => Number(r.t?.[role.timing])).filter((n) => Number.isFinite(n) && n > 0);
    out[role.key] = { median_ms: median(xs), samples: xs.length };
  }
  return out;
}

modelRolesRouter.get('/models/roles', async (_req, res, next) => {
  try {
    const settings = await one(`SELECT * FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`);
    const registry = await q(
      `SELECT name, model_name, metadata FROM ai_models
        WHERE is_active = TRUE AND deleted_at IS NULL ORDER BY name ASC`,
    );
    let installed = [];
    let ollamaError = null;
    try { installed = await installedModels(); } catch (e) { ollamaError = e?.message || String(e); }
    const byTag = new Map(installed.map((m) => [m.name, m]));
    const latency = await roleLatency().catch(() => ({}));
    const effective = await effectiveModels(settings).catch(() => ({}));

    const chat = [];
    const seen = new Set();
    for (const r of registry) {
      if ((r.metadata?.role || 'chat') === 'embed') continue;
      const tag = r.model_name || r.name;
      chat.push({ name: r.name, model_name: tag, registered: true, installed: byTag.has(tag), tool_calling: byTag.get(tag)?.tool_calling ?? null, size: byTag.get(tag)?.size ?? null });
      seen.add(r.name);
    }
    for (const m of installed) {
      if (isEmbedTag(m.name) || seen.has(m.name)) continue;
      chat.push({ name: m.name, model_name: m.name, registered: false, installed: true, tool_calling: m.tool_calling, size: m.size });
    }
    const embed = installed.filter((m) => isEmbedTag(m.name)).map((m) => ({ name: m.name, model_name: m.name, registered: false, installed: true, tool_calling: null, size: m.size }));

    res.json({
      roles: MODEL_ROLES.map((r) => ({
        key: r.key, label: r.label, stage: r.stage, empty_label: r.empty,
        needs_tools: Boolean(r.needs_tools), owner_only: Boolean(r.owner_only),
        value: settingValue(settings, r.setting),
        effective: effective[r.key]?.name ?? null,
        median_ms: latency[r.key]?.median_ms ?? null, samples: latency[r.key]?.samples ?? 0,
      })),
      options: { chat, embed },
      ollama_error: ollamaError,
    });
  } catch (e) { next(e); }
});

/** PUT /models/roles/:role { model } — set (or, with null, clear) the model for a role. */
modelRolesRouter.put('/models/roles/:role', async (req, res, next) => {
  try {
    const role = ROLE.get(req.params.role);
    if (!role) return res.status(404).json({ ok: false, error: 'unknown role' });
    if (role.owner_only && req.user?.role !== 'owner') {
      return res.status(403).json({ ok: false, error: 'only owners can change the embeddings model' });
    }
    const raw = req.body?.model;
    const model = typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 200) : null;

    if (model && role.key !== 'embed') {
      const known = await one(`SELECT id FROM ai_models WHERE name = $1 AND deleted_at IS NULL LIMIT 1`, [model]);
      if (!known) {
        let tags = [];
        try { tags = (await listModels()).map((m) => m.name); } catch { /* checked below */ }
        if (!tags.includes(model)) return res.status(400).json({ ok: false, error: `${model} is not installed on the AI server` });
        const t = nowMs();
        await q(
          `INSERT INTO ai_models (id, name, model_name, temperature, is_active, is_default, metadata, created_at, updated_at)
           VALUES ($1, $2, $2, 0.2, TRUE, FALSE, $3::jsonb, $4, $4)`,
          [id('mdl'), model, JSON.stringify({ role: 'chat', registered_by: 'role_picker' }), t],
        );
      } else {
        await q(`UPDATE ai_models SET is_active = TRUE, updated_at = $2 WHERE id = $1`, [known.id, nowMs()]);
      }
    }
    if (role.key === 'embed' && !model) return res.status(400).json({ ok: false, error: 'the embeddings model cannot be empty' });

    // Every role rides in metadata; embed_model is also a column.
    const t = nowMs();
    if (role.key === 'embed') {
      await q(`UPDATE ai_settings SET embed_model = $1, metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('embed_model', $1::text), updated_at = $2
                WHERE tenant_id = app_tenant()`, [model, t]);
    } else {
      await q(`UPDATE ai_settings SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object($1::text, $2::text), updated_at = $3
                WHERE tenant_id = app_tenant()`, [role.setting, model, t]);
    }
    res.json({ ok: true, role: role.key, value: model });
  } catch (e) { next(e); }
});

/** POST /models/roles/:role/test { model? } — one short prompt to the role's model, timed. */
modelRolesRouter.post('/models/roles/:role/test', async (req, res, next) => {
  try {
    const role = ROLE.get(req.params.role);
    if (!role) return res.status(404).json({ ok: false, error: 'unknown role' });
    const settings = await one(`SELECT * FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`);
    // An empty role is tested on the model it falls back to.
    const name = (typeof req.body?.model === 'string' && req.body.model.trim())
      || settingValue(settings, role.setting)
      || (await effectiveModels(settings).catch(() => ({})))[role.key]?.name;
    if (!name) return res.status(400).json({ ok: false, error: `no model runs ${role.label}` });
    const row = await one(`SELECT model_name FROM ai_models WHERE name = $1 AND deleted_at IS NULL LIMIT 1`, [name]);
    const tag = row?.model_name || name;
    const started = Date.now();
    try {
      if (role.key === 'embed') {
        const { embed } = await import('../ollama.js');
        const out = await embed('test', tag);
        return res.json({ ok: true, model: tag, ms: Date.now() - started, reply: `${out?.vector?.length ?? 0} dimensions` });
      }
      const out = await generate({ model: tag, system: 'Answer in one short sentence.', prompt: 'Say hello to a customer of a small store.', temperature: 0 });
      res.json({ ok: true, model: tag, ms: Date.now() - started, reply: String(out?.text || '').trim().slice(0, 300) });
    } catch (e) {
      res.json({ ok: false, model: tag, ms: Date.now() - started, error: String(e?.message || e).slice(0, 300) });
    }
  } catch (e) { next(e); }
});
