// src/routes/settings.js
import { Router } from 'express';
import { q, one, nowMs } from '../db.js';
import { listModels } from '../ollama.js';
import { normalizeProfile, profileFromSettings, profileSettings } from '../langchain/agentProfile.js';
import { previewProfileReply } from '../langchain/compose.js';

export const settingsRouter = Router();

/* ────────────────────────────────────────────────────────── */
/*  Column spec                                                */
/* ────────────────────────────────────────────────────────── */

const COLUMNS = {
  /* runtime */
  enabled:              { type: 'boolean' },
  auto_respond:         { type: 'boolean' },
  training_mode:        { type: 'boolean' },   // legacy; no longer picks the engine
  train_mode:           { type: 'text' },      // off | guided | free

  /* model wiring */
  default_model_id:     { type: 'text' },
  default_model:        { type: 'text' },
  fallback_model_id:    { type: 'text' },
  fallback_prompt:      { type: 'text' },
  embed_model:          { type: 'text' },

  /* generation */
  max_response_length:  { type: 'number', int: true },
  temperature:          { type: 'number' },
  response_style:       { type: 'text' },
  fallback_message:     { type: 'text' },

  /* retrieval + classification */
  confidence_threshold: { type: 'number' },
  ambiguity_gap:        { type: 'number' },
  rag_neighbors:        { type: 'number', int: true },
  rag_examples:         { type: 'number', int: true },
  rag_min_score:        { type: 'number' },

  /* guardrails */
  handoff_guidance:     { type: 'text' },

  /* catalogs */
  allowed_topics:       { type: 'json' },
  allowed_commands:     { type: 'json' },
  kinds:                { type: 'json' },
  slots:                { type: 'json' },

  /* freeform */
  metadata:             { type: 'json', merge: true },
};

/* Keys persisted as first-class model slots. Rides in the column when
   present and in metadata as a durable copy. */
const MODEL_SLOT_KEYS = [
  'default_model',
  'fallback_model_id',
  'classify_model',
  'extract_model',
  'agent_model',
  'compose_model',
];

/* ────────────────────────────────────────────────────────── */
/*  Coercion                                                   */
/* ────────────────────────────────────────────────────────── */

function coerce(kind, spec, raw) {
  if (raw === undefined) return undefined;
  if (raw === null) {
    if (kind === 'json') return {};
    return null;
  }
  switch (kind) {
    case 'boolean':
      if (typeof raw === 'boolean') return raw;
      if (typeof raw === 'string') return raw === 'true' || raw === 'yes' || raw === '1';
      return !!raw;

    case 'number': {
      const n = Number(raw);
      if (!Number.isFinite(n)) return undefined;
      return spec.int ? Math.trunc(n) : n;
    }

    case 'text':
      if (typeof raw === 'string') return raw.trim() || null;
      return String(raw);

    case 'json': {
      if (spec.merge && raw && typeof raw === 'object' && !Array.isArray(raw)) {
        return raw;
      }
      if (Array.isArray(raw)) return raw;
      if (raw && typeof raw === 'object') return raw;
      if (typeof raw === 'string') {
        try { return JSON.parse(raw); } catch { return undefined; }
      }
      return undefined;
    }

    default:
      return raw;
  }
}

/* ────────────────────────────────────────────────────────── */
/*  Shape                                                      */
/* ────────────────────────────────────────────────────────── */

function normalizeOut(row) {
  if (!row) return row;
  const meta = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
  const out = { ...row };
  for (const key of MODEL_SLOT_KEYS) {
    const columnVal = row[key];
    const metaVal = meta[key];
    out[key] = columnVal ?? metaVal ?? null;
  }
  // The agent profile (Studio v2 §9); a store that never saved one gets one read off its numbers.
  const { profile, inferred } = profileFromSettings(row);
  out.profile = profile;
  out.profile_inferred = inferred;
  return out;
}

/* ────────────────────────────────────────────────────────── */
/*  GET /settings                                              */
/* ────────────────────────────────────────────────────────── */

settingsRouter.get('/settings', async (_req, res, next) => {
  try {
    const row = await one(`SELECT * FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`);
    if (!row) return res.json({});
    res.json(normalizeOut(row));
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  POST /settings/preview                                     */
/* ────────────────────────────────────────────────────────── */

/**
 * POST /settings/preview { profile, message_id? }
 * Re-writes one stored reply with an unsaved profile, from that turn's own compose prompt:
 * nothing is classified, retrieved, run or saved. Without message_id, the store's latest
 * composed reply that is not a confirmation question.
 */
settingsRouter.post('/settings/preview', async (req, res, next) => {
  try {
    const profile = normalizeProfile(req.body?.profile);
    const params = [];
    let where = `direction = 'out' AND deleted_at IS NULL
         AND meta->'analysis'->'compose'->'trace'->>'system' IS NOT NULL
         AND COALESCE(meta->'analysis'->'compose'->>'awaiting', '') <> 'confirmation'
         AND COALESCE(meta->'loop'->>'mode', '') <> 'strict'`;
    if (req.body?.message_id) { params.push(String(req.body.message_id)); where += ` AND id = $1`; }
    const msg = await one(
      `SELECT id, message, parent_id, meta FROM ai_messages WHERE ${where} ORDER BY created_at DESC LIMIT 1`, params);
    if (!msg) return res.status(404).json({ ok: false, error: 'no stored reply to preview yet: send a message in the Playground first' });
    const inbound = msg.parent_id ? await one(`SELECT message FROM ai_messages WHERE id = $1`, [msg.parent_id]) : null;
    const preview = await previewProfileReply(msg.meta.analysis.compose.trace, profile);
    res.json({
      ok: true, message_id: msg.id, customer_text: inbound?.message ?? null, original: msg.message,
      preview: preview.text, ms: preview.ms, flags: preview.flags, settings: profileSettings(profile),
    });
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  PATCH /settings                                            */
/* ────────────────────────────────────────────────────────── */

settingsRouter.patch('/settings', async (req, res, next) => {
  try {
    let body = req.body || {};
    if (!body || typeof body !== 'object') {
      return res.status(400).json({ error: 'invalid body' });
    }
    // A profile writes the settings it drives; the profile itself lives in metadata.
    if (body.profile && typeof body.profile === 'object') {
      const profile = normalizeProfile(body.profile);
      const { profile: _drop, ...rest } = body;
      body = {
        ...rest,
        ...profileSettings(profile),
        metadata: { ...(rest.metadata && typeof rest.metadata === 'object' ? rest.metadata : {}), profile },
      };
    }
    if ('train_mode' in body && !['off', 'guided', 'free'].includes(body.train_mode)) {
      return res.status(400).json({ error: 'train_mode must be off, guided or free' });
    }

    // Snapshot metadata for merge + mirror.
    const existing = await one(
      `SELECT metadata FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`,
    );
    const existingMeta =
      existing?.metadata && typeof existing.metadata === 'object'
        ? existing.metadata
        : {};

    const fields = [];
    const values = [];
    let i = 1;

    // Track which columns we've already assigned to avoid duplicates.
    const assignedColumns = new Set();

    let metadataPatch = null;

    /* ── Whitelisted columns ────────────────────────────── */
    for (const [key, spec] of Object.entries(COLUMNS)) {
      if (!(key in body)) continue;

      const coerced = coerce(spec.type, spec, body[key]);
      if (coerced === undefined) continue;

      if (spec.merge) {
        // metadata: accumulate, don't write yet
        metadataPatch = { ...(metadataPatch || existingMeta), ...coerced };
        continue;
      }

      if (spec.type === 'json') {
        fields.push(`${key} = $${i++}::jsonb`);
        values.push(JSON.stringify(coerced ?? {}));
      } else {
        fields.push(`${key} = $${i++}`);
        values.push(coerced);
      }
      assignedColumns.add(key);
    }

    /* ── Model slots: write metadata, mirror into column once ── */
    // For each model slot present in the request, we always merge the
    // value into metadata. If it's also a known column and hasn't been
    // assigned yet, we add the column assignment exactly once.
    for (const key of MODEL_SLOT_KEYS) {
      const fromTop = key in body ? body[key] : undefined;
      const fromMeta =
        body.metadata && typeof body.metadata === 'object' && key in body.metadata
          ? body.metadata[key]
          : undefined;

      const raw = fromTop !== undefined ? fromTop : fromMeta;
      if (raw === undefined) continue;

      const coerced = coerce('text', {}, raw); // '' -> null
      metadataPatch = { ...(metadataPatch || existingMeta), [key]: coerced };

      // Column write only if:
      //   - the DB knows about this column, AND
      //   - we haven't already assigned it in the whitelist loop, AND
      //   - the client actually sent it at the top level (so clearing
      //     via metadata-only doesn't silently overwrite the column)
      if (
        key in COLUMNS &&
        !assignedColumns.has(key) &&
        fromTop !== undefined
      ) {
        fields.push(`${key} = $${i++}`);
        values.push(coerced);
        assignedColumns.add(key);
      }
    }

    /* ── Commit metadata if anything accumulated ─────────── */
    if (metadataPatch) {
      fields.push(`metadata = $${i++}::jsonb`);
      values.push(JSON.stringify(metadataPatch));
    }

    if (!fields.length) {
      return res.status(400).json({ error: 'no valid fields' });
    }

    fields.push(`updated_at = $${i++}`);
    values.push(nowMs());

    await q(
      `UPDATE ai_settings SET ${fields.join(', ')} WHERE tenant_id = app_tenant()`,
      values,
    );

    const row = await one(`SELECT * FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`);
    res.json(normalizeOut(row));
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  Scopes / kinds (unchanged)                                 */
/* ────────────────────────────────────────────────────────── */

settingsRouter.get('/scopes', async (_req, res, next) => {
  try {
    const rows = await q(
      `SELECT DISTINCT scope FROM ai_intents
        WHERE deleted_at IS NULL AND scope IS NOT NULL
        ORDER BY scope ASC`,
    );
    const scopes = (rows?.rows || rows || []).map((r) => r.scope);
    res.json({ scopes });
  } catch (e) { next(e); }
});

settingsRouter.post('/scopes', async (req, res, next) => {
  const { name } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name required' });
  res.json({ scope: String(name) });
});

settingsRouter.get('/kinds', async (_req, res, next) => {
  try {
    const row = await one(`SELECT kinds FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`);
    const kinds = normalizeKinds(row?.kinds);
    res.json({ kinds });
  } catch (e) { next(e); }
});

settingsRouter.post('/kinds', async (req, res, next) => {
  try {
    const { name } = req.body || {};
    if (!name) return res.status(400).json({ error: 'name required' });

    const row = await one(`SELECT kinds FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`);
    const current = Array.isArray(row?.kinds) ? row.kinds.slice() : [];
    const exists = current.some(
      (k) => (typeof k === 'string' ? k : k.value) === name,
    );
    if (!exists) {
      current.push({ value: String(name), label: String(name) });
      await q(
        `UPDATE ai_settings SET kinds=$1::jsonb, updated_at=$2 WHERE tenant_id = app_tenant()`,
        [JSON.stringify(current), nowMs()],
      );
    }
    res.json({ kind: String(name) });
  } catch (e) { next(e); }
});

settingsRouter.get('/models', async (_req, res, next) => {
  try {
    const models = await listModels();
    res.json({ models });
  } catch {
    res.json({ models: [] });
  }
});

function normalizeKinds(raw) {
  if (Array.isArray(raw) && raw.length) {
    return raw.map((k) => (typeof k === 'string' ? k : k.value)).filter(Boolean);
  }
  return ['example', 'rag', 'promoted', 'faq', 'feedback'];
}