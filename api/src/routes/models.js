import { Router } from 'express';
import { z } from 'zod';
import { listModels, pullModel, createModel, listLocal, CHAT_MODEL, show, remove, chat } from '../ollama.js';   // pullModel: add this to ollama.js
import { q, one } from '../db.js';
import { id, now } from '../utils/ids.js';
import {getModel} from '../services/models.js';

export const modelsRouter = Router();

const validate = (schema, body) => {
  const p = schema.safeParse(body);
  return p.success ? { data: p.data } : { error: p.error.issues };
}

const asObj = (v, fb = {}) => {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try { const p = JSON.parse(v); return p && typeof p === 'object' ? p : fb; } catch { return fb; }
  }
  return fb;
};

/* ────────────────────────────────────────────────────────── */
/*  Schemas                                                    */
/* ────────────────────────────────────────────────────────── */

const ExamplePair = z.object({
  input: z.string(),
  output: z.string(),
}).passthrough();

const ModelBody = z.object({
  name: z.string().min(1),
  scope: z.string().default('general'),
  dialect: z.string().nullable().optional(),
  intents: z.array(z.string()).default([]),
  system_prompt: z.string().default(''),
  examples: z.array(ExamplePair).default([]),
  model_name: z.string().nullable().optional(),
  temperature: z.coerce.number().default(0.20),
  is_active: z.coerce.boolean().default(true),
  is_default: z.coerce.boolean().default(false),
  metadata: z.record(z.string(), z.any()).default({}),
});

const BulkBody = z.object({
  items: z.array(z.any()).min(1).max(500),
  on_conflict: z.enum(['skip', 'update', 'error']).default('skip'),
});

/* ────────────────────────────────────────────────────────── */
/*  Shape                                                      */
/* ────────────────────────────────────────────────────────── */

function shapeModel(row, exampleCount) {
  if (!row) return null;
  const meta = row.metadata || {};
  return {
    id: row.id,
    name: row.name,
    scope: row.scope,
    dialect: row.dialect ?? undefined,
    intents: row.intents ?? [],
    system_prompt: row.system_prompt,
    examples: row.examples ?? [],
    model_name: row.model_name ?? undefined,
    temperature: row.temperature != null ? Number(row.temperature) : 0.2,
    is_active: !!row.is_active,
    is_default: !!row.is_default,

    // surface metadata-based extras
    role: meta.role ?? (meta.is_default_embed ? 'embed' : 'chat'),
    family: meta.family ?? undefined,
    parameter_size: meta.parameter_size ?? undefined,
    quantization_level: meta.quantization_level ?? undefined,
    size: meta.size ?? undefined,
    description: meta.description ?? undefined,
    default_params: meta.default_params ?? {},
    is_default_chat: !!row.is_default,
    is_default_embed: !!meta.is_default_embed,
    source: meta.source ?? 'custom',

    example_count: exampleCount,
    created_at: row.created_at != null ? Number(row.created_at) : undefined,
  };
}

/* ────────────────────────────────────────────────────────── */
/*  Helpers                                                    */
/* ────────────────────────────────────────────────────────── */

function toParams(rowId, b, t) {
  const meta = { ...(b.metadata ?? {}) };
  for (const k of [
    'role', 'family', 'parameter_size', 'quantization_level', 'size',
    'description', 'default_params', 'source',
  ]) {
    if (b[k] !== undefined) meta[k] = b[k];
  }
  if (b.is_default_embed !== undefined) meta.is_default_embed = !!b.is_default_embed;
  return [
    rowId,
    b.name,
    b.scope ?? 'general',
    b.dialect ?? null,
    b.intents ?? [],
    b.system_prompt ?? '',
    JSON.stringify(b.examples ?? []),
    b.model_name ?? null,
    b.temperature ?? 0.2,
    b.is_active ?? true,
    b.is_default ?? false,
    JSON.stringify(meta),
    t,
  ];
}

const SELECT_COLS = `
  id, name, scope, dialect, intents, system_prompt, examples,
  model_name, temperature, is_active, is_default, metadata,
  created_at, updated_at
`;

async function findByName(name) {
  return one(
    `SELECT ${SELECT_COLS} FROM ai_models
      WHERE name = $1 AND deleted_at IS NULL`,
    [name],
  );
}
async function findById(rowId) {
  return one(
    `SELECT ${SELECT_COLS} FROM ai_models
      WHERE id = $1 AND deleted_at IS NULL`,
    [rowId],
  );
}

/* ────────────────────────────────────────────────────────── */
/*  Ollama → registry upsert                                   */
/* ────────────────────────────────────────────────────────── */

async function upsertOllamaModels(rows) {
  for (const m of rows) {
    const existing = await findByName(m.name);

    const extras = {
      family: m.details?.family ?? null,
      parameter_size: m.details?.parameter_size ?? null,
      quantization_level: m.details?.quantization_level ?? null,
      size: m.size ?? null,
      source: 'ollama',
    };

    if (existing) {
      const meta = existing.metadata || {};
      if (meta.source === 'custom') continue;
      const merged = { ...meta, ...extras };
      await q(
        `UPDATE ai_models SET metadata=$1::jsonb, updated_at=$2 WHERE id=$3`,
        [JSON.stringify(merged), now(), existing.id],
      );
      continue;
    }

    const rowId = id('mdl');
    const t = now();
    const meta = { role: 'chat', ...extras };

    await q(
      `INSERT INTO ai_models
         (id, name, scope, dialect, intents, system_prompt, examples,
          model_name, temperature, is_active, is_default, metadata,
          created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5::text[],$6,$7::jsonb,
               $8,$9,$10,$11,$12::jsonb,
               $13,$13)`,
      [
        rowId, m.name, 'general', null, [], '', '[]',
        null, 0.2, true, false, JSON.stringify(meta), t,
      ],
    );
  }
}

/* ────────────────────────────────────────────────────────── */
/*  GET /models (compat)                                       */
/* ────────────────────────────────────────────────────────── */


modelsRouter.get('/models', async (_req, res, next) => {
  try {
    // const settings = await one(
    //   `SELECT default_model, embed_model FROM ai_settings WHERE tenant_id = app_tenant()`,
    // );

    // Ollama offline should NOT 500 this endpoint.
    let models = [];
    let ollamaError = null;
    try {
      models = await listModels();
    } catch (e) {
      ollamaError = e.message || String(e);
    }

    res.json({
      // default_model: settings?.default_model,
      // embed_model: settings?.embed_model,
      models: models.map((m) => ({
        name: m.name,
        size: m.size,
        modified_at: m.modified_at,
        family: m.details?.family,
        parameter_size: m.details?.parameter_size,
        quantization_level: m.details?.quantization_level,
      })),
      len: models.length,
      ollama_error: ollamaError,
    });
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  GET /models/detailed                                       */
/* ────────────────────────────────────────────────────────── */

modelsRouter.get('/models/detailed', async (_req, res, next) => {
  try {
    // 1. Registry from Postgres — always available.
    const rows = await q(
      `SELECT ${SELECT_COLS}
         FROM ai_models
        WHERE deleted_at IS NULL
        ORDER BY name ASC`,
    );

    // 2. Example counts (best-effort).
    let countMap = new Map();
    try {
      const counts = await q(
        `SELECT model_id, COUNT(*)::int AS n
           FROM ai_training
          WHERE model_id IS NOT NULL
          GROUP BY model_id`,
      );
      countMap = new Map(counts.map((c) => [c.model_id, c.n]));
    } catch {}

    // 3. Installed tags from Ollama — best-effort, degrade gracefully.
    let installed = new Set();
    let ollamaError = null;
    try {
      const ollama = await listModels();
      installed = new Set(ollama.map((m) => m.name));
    } catch (e) {
      ollamaError = e.message || String(e);
    }

    const settings = await one(
      `SELECT default_model, embed_model FROM ai_settings WHERE tenant_id = app_tenant()`,
    );

    res.json({
      default_model: settings?.default_model,
      embed_model: settings?.embed_model,
      installed_tags: [...installed].sort(),
      models: rows.map((r) => {
        const shaped = shapeModel(r, countMap.get(r.id) ?? 0);
        const tag = r.model_name || r.name;
        return { ...shaped, installed: installed.has(tag) };
      }),
      len: rows.length,
      ollama_error: ollamaError,
    });
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  POST /models                                               */
/* ────────────────────────────────────────────────────────── */

modelsRouter.post('/models', async (req, res, next) => {
  try {
    const b = ModelBody.parse(req.body);

    const dupe = await findByName(b.name);
    if (dupe) return res.status(409).json({ error: 'model name already exists' });

    const rowId = id('mdl');
    const t = now();

    if (b.is_default) {
      await q(`UPDATE ai_models SET is_default=false WHERE is_default=true`, []);
    }

    await q(
      `INSERT INTO ai_models
         (id, name, scope, dialect, intents, system_prompt, examples,
          model_name, temperature, is_active, is_default, metadata,
          created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5::text[],$6,$7::jsonb,
               $8,$9,$10,$11,$12::jsonb,
               $13,$13)`,
      toParams(rowId, b, t),
    );

    const row = await findById(rowId);
    res.status(201).json(shapeModel(row));
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  POST /models/bulk                                          */
/* ────────────────────────────────────────────────────────── */

modelsRouter.post('/models/bulk', async (req, res, next) => {
  try {
    const { items, on_conflict } = BulkBody.parse(req.body);

    const summary = {
      total: items.length,
      created: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
      ids: [],
      results: [],
    };

    for (let idx = 0; idx < items.length; idx++) {
      const raw = items[idx];
      const label = raw?.name ?? `#${idx}`;

      let b;
      try {
        b = ModelBody.parse(raw);
      } catch (e) {
        summary.failed += 1;
        summary.results.push({
          index: idx, name: label, status: 'failed', error: 'validation',
          details: e.issues?.map((i) => ({ path: i.path.join('.'), message: i.message })),
        });
        continue;
      }

      const existing = await findByName(b.name);

      if (existing) {
        if (on_conflict === 'skip') {
          summary.skipped += 1;
          summary.results.push({ index: idx, name: b.name, status: 'skipped', reason: 'exists' });
          continue;
        }
        if (on_conflict === 'error') {
          summary.failed += 1;
          summary.results.push({ index: idx, name: b.name, status: 'failed', error: 'duplicate' });
          continue;
        }

        const prevMeta = existing.metadata || {};
        const patch = {
          scope: b.scope,
          dialect: b.dialect ?? null,
          intents: b.intents ?? [],
          system_prompt: b.system_prompt ?? '',
          examples: b.examples ?? [],
          model_name: b.model_name ?? null,
          temperature: b.temperature ?? 0.2,
          is_active: b.is_active ?? true,
          is_default: b.is_default ?? false,
          metadata: {
            ...prevMeta,
            ...(b.metadata ?? {}),
            ...(b.role !== undefined ? { role: b.role } : {}),
            ...(b.family !== undefined ? { family: b.family } : {}),
            ...(b.parameter_size !== undefined ? { parameter_size: b.parameter_size } : {}),
            ...(b.quantization_level !== undefined ? { quantization_level: b.quantization_level } : {}),
            ...(b.size !== undefined ? { size: b.size } : {}),
            ...(b.description !== undefined ? { description: b.description } : {}),
            ...(b.default_params !== undefined ? { default_params: b.default_params } : {}),
            ...(b.is_default_embed !== undefined ? { is_default_embed: b.is_default_embed } : {}),
          },
        };

        if (patch.is_default) {
          await q(`UPDATE ai_models SET is_default=false WHERE id<>$1`, [existing.id]);
        }

        await q(
          `UPDATE ai_models SET
             scope=$1, dialect=$2, intents=$3::text[], system_prompt=$4,
             examples=$5::jsonb, model_name=$6, temperature=$7,
             is_active=$8, is_default=$9, metadata=$10::jsonb, updated_at=$11
           WHERE id=$12`,
          [
            patch.scope, patch.dialect, patch.intents, patch.system_prompt,
            JSON.stringify(patch.examples), patch.model_name, patch.temperature,
            patch.is_active, patch.is_default, JSON.stringify(patch.metadata),
            now(), existing.id,
          ],
        );

        summary.updated += 1;
        summary.ids.push(existing.id);
        summary.results.push({ index: idx, id: existing.id, name: b.name, status: 'updated' });
        continue;
      }

      const rowId = id('mdl');
      const t = now();

      if (b.is_default) {
        await q(`UPDATE ai_models SET is_default=false WHERE is_default=true`, []);
      }

      await q(
        `INSERT INTO ai_models
           (id, name, scope, dialect, intents, system_prompt, examples,
            model_name, temperature, is_active, is_default, metadata,
            created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5::text[],$6,$7::jsonb,
                 $8,$9,$10,$11,$12::jsonb,
                 $13,$13)`,
        toParams(rowId, b, t),
      );

      summary.created += 1;
      summary.ids.push(rowId);
      summary.results.push({ index: idx, id: rowId, name: b.name, status: 'created' });
    }

    res.status(summary.failed === 0 ? 201 : 207).json(summary);
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  GET /models/:id                                            */
/* ────────────────────────────────────────────────────────── */

modelsRouter.get('/models/:id', async (req, res, next) => {
  try {
    const row = await findById(req.params.id);
    if (!row) return res.status(404).json({ error: 'not found' });

    let n = 0;
    try {
      const cnt = await one(
        `SELECT COUNT(*)::int AS n FROM ai_training WHERE model_id=$1`,
        [req.params.id],
      );
      n = cnt?.n ?? 0;
    } catch {}
    res.json(shapeModel(row, n));
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  PATCH /models/:id                                          */
/* ────────────────────────────────────────────────────────── */

modelsRouter.patch('/models/:id', async (req, res, next) => {
  try {
    const b = req.body || {};

    const existing = await findById(req.params.id);
    if (!existing) return res.status(404).json({ error: 'not found' });

    const prevMeta = existing.metadata || {};

    const patch = {};
    const metaPatch = {};

    for (const k of [
      'name', 'scope', 'dialect', 'intents', 'system_prompt',
      'examples', 'model_name', 'temperature', 'is_active', 'is_default',
    ]) {
      if (k in b) patch[k] = b[k];
    }
    for (const k of [
      'role', 'family', 'parameter_size', 'quantization_level', 'size',
      'description', 'default_params', 'is_default_embed', 'source',
    ]) {
      if (k in b) metaPatch[k] = b[k];
    }
    if ('metadata' in b && b.metadata && typeof b.metadata === 'object') {
      Object.assign(metaPatch, b.metadata);
    }

    if (!Object.keys(patch).length && !Object.keys(metaPatch).length) {
      return res.status(400).json({ error: 'no valid fields' });
    }

    if (patch.is_default === true) {
      await q(`UPDATE ai_models SET is_default=false WHERE id<>$1`, [req.params.id]);
    }

    const fields = [];
    const values = [];
    let i = 1;

    for (const [k, v] of Object.entries(patch)) {
      const cast =
        k === 'intents' ? '::text[]'
        : k === 'examples' ? '::jsonb'
        : '';
      fields.push(`${k}=$${i++}${cast}`);
      values.push(k === 'examples' ? JSON.stringify(v ?? []) : v);
    }

    if (Object.keys(metaPatch).length) {
      fields.push(`metadata=$${i++}::jsonb`);
      values.push(JSON.stringify({ ...prevMeta, ...metaPatch }));
    }

    fields.push(`updated_at=$${i++}`);
    values.push(now());

    values.push(req.params.id);

    await q(
      `UPDATE ai_models SET ${fields.join(', ')}
        WHERE id=$${i} AND deleted_at IS NULL`,
      values,
    );

    const row = await findById(req.params.id);
    res.json(shapeModel(row));
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  DELETE /models/:id (soft)                                  */
/* ────────────────────────────────────────────────────────── */

modelsRouter.delete('/models/:id', async (req, res, next) => {
  try {
    const row = await findById(req.params.id);
    if (!row) return res.status(404).json({ error: 'not found' });
    const model = await show(row?.name).catch(() => {});

    


    await q(`UPDATE ai_models SET deleted_at=$1 WHERE id=$2`, [now(), req.params.id]);
    if(model?.name){
        remove(model?.name)
    }
    res.status(204).end();
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  POST /models/:id/repush — (re)install the model on Ollama  */
/* ────────────────────────────────────────────────────────── */

/* ────────────────────────────────────────────────────────── */
/*  POST /models/:id/repush                                    */
/*  Build (or rebuild) the model on Ollama from this registry. */
/* ────────────────────────────────────────────────────────── */

const repushSchema = z.object({
  // Optional override for the destination tag. Falls back to
  // metadata.pushed_tag and then row.name.
  tag: z.string().min(1).optional(),

  // If the base tag isn't installed, pull it automatically.
  pull_base: z.coerce.boolean().default(true),

  // Remove the destination tag before rebuilding (default: overwrite in place).
  force_remove: z.coerce.boolean().default(true),

  // Skip the Ollama create call and only return the resolved plan.
  dry_run: z.coerce.boolean().default(false),

  // Optional overrides for parameters / system prompt.
  parameters_override: z.record(z.string(), z.any()).optional(),
  system_prompt_override: z.string().nullable().optional(),
});

/** Keep only finite numeric params Ollama understands. */
function cleanParameters(input) {
  const out = {};
  for (const [k, v] of Object.entries(input || {})) {
    if (v == null) continue;
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
      continue;
    }
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v);
      if (Number.isFinite(n)) out[k] = n;
      continue;
    }
    if (typeof v === 'boolean') out[k] = v ? 'true' : 'false';
  }
  return out;
}

modelsRouter.post('/models/:id/repush', async (req, res, next) => {
  try {
    const { data, error } = validate(repushSchema, req.body || {});
    if (error) {
      return res.status(400).json({ error: 'invalid_request', issues: error });
    }
console.log(data, 'dataaa')
    // ── 1. Load + guard ──────────────────────────────────
    const row = await getModel(req.params.id);
    if (!row) return res.status(404).json({ error: 'model_not_found' });

    const metadata = asObj(row.metadata);
    const role = metadata.role || 'chat';

    if (role === 'embed') {
      return res.status(400).json({
        error: 'embed_model_not_pushable',
        detail: 'embedding models cannot be built as chat models on Ollama',
      });
    }

    // ── 2. Resolve base + destination ────────────────────
    const base =
      row.model_name ||
      metadata.base_model ||
      CHAT_MODEL;


console.log(row, base, 'MOODEL')

    const requested = String(
      data.tag ?? metadata.pushed_tag ?? row.name ?? '',
    ).trim();

    let target = requested;
    if (!target) {
      // Fall back to the raw row name if the sanitizer emptied the string.
      target = row.name;
    }
    if (!target) {
      return res.status(400).json({
        error: 'invalid_target_tag',
        requested,
      });
    }

    // ── 3. Assemble parameters ───────────────────────────
    const parameters = cleanParameters({
      temperature: Number(row.temperature ?? 0.2),
      ...(metadata.default_params || {}),
      ...(data.parameters_override || {}),
    });

    // ── 4. Assemble system prompt ────────────────────────
    const system =
      data.system_prompt_override ??
      row.system_prompt ??
      '';

    // ── 5. Plan (also returned in dry_run) ───────────────
    const plan = {
      model_id: row.id,
      model_name: row.name,
      target,
      base,
      role,
      system_prompt_len: system.length,
      parameters,
      force_remove: data.force_remove,
      pull_base: data.pull_base,
    };

    if (data.dry_run) {
      return res.json({ ok: true, dry_run: true, plan });
    }

    // ── 6. Base availability (refresh snapshot) ──────────
    let local = await listLocal() .catch(() => []);

    const matches = (list, needle) =>
      list.some(
        (m) => m.name === needle || m.name.startsWith(`${needle}:`),
      );



    if (!matches(local, base)) {
      if (!data.pull_base) {
        return res.status(409).json({
          error: 'base_not_available',
          base,
          hint: 'resend with { "pull_base": true } to pull automatically',
        });
      }
      try {
        await pullModel(base);
        // Refresh after pull so existence checks use fresh data.
        local = await listLocal().catch(() => local);
      } catch (e) {
        return res.status(502).json({
          error: 'base_pull_failed',
          base,
          message: e?.message || String(e),
        });
      }
    }

    // ── 7. Remove existing target if requested ───────────
    const modelExists = matches(local, target);

    let removed = false;

    if (modelExists && data.force_remove) {
      try {
        await remove(target);
        removed = true;
      } catch {
        // best-effort — create will still overwrite
      }
    }


    // ── 8. Mark as running ───────────────────────────────
    const stamp = now();
    const runningMeta = {
      ...metadata,
      push_state: 'running',
      push_started_at: stamp,
      push_error: null,
      push_dest: target,
      push_base: base,
    };
    await q(
      `UPDATE ai_models SET metadata=$1, updated_at=$2 WHERE id=$3`,
      [JSON.stringify(runningMeta), stamp, row.id],
    );

    // ── 9. Create on Ollama ──────────────────────────────
    let created;
    try {
      created = await createModel({
        model: target,
        from: base,
        system: system || undefined,
        parameters,
        stream: false,
      });
    } catch (e) {
      const failStamp = now();
      const failMeta = {
        ...runningMeta,
        push_state: 'error',
        push_finished_at: failStamp,
        push_error: e?.message || String(e),
      };
      await q(
        `UPDATE ai_models SET metadata=$1, updated_at=$2 WHERE id=$3`,
        [JSON.stringify(failMeta), failStamp, row.id],
      );
      return res.status(502).json({
        error: 'ollama_create_failed',
        target,
        base,
        message: e?.message || 'create failed',
      });
    }

    // ── 10. Persist success metadata ─────────────────────
    const doneStamp = now();
    const doneMeta = {
      ...runningMeta,
      base_model: base,
      pushed_tag: target,
      pushed_at: doneStamp,
      push_state: 'done',
      push_finished_at: doneStamp,
      push_result: created?.status ?? 'success',
      push_overwrote: modelExists && !removed, // overwrote in-place
      push_removed: removed,
    };






    await q(
      `UPDATE ai_models SET name=$1, metadata=$2, updated_at=$3 WHERE id=$4`,
      [target, JSON.stringify(doneMeta), doneStamp, row.id],
    );
    // ── 11. Verify ───────────────────────────────────────
    const verified = await show(target)
      .then(() => true)
      .catch(() => false);

    res.json({
      ok: true,
      model_id: row.id,
      target,
      base,
      parameters,
      removed,
      overwrote: modelExists && !removed,
      verified,
      plan,
    });
  } catch (e) {
    next(e);
  }
});

/* ────────────────────────────────────────────────────────── */
/*  POST /models/:id/examples/bulk                             */
/* ────────────────────────────────────────────────────────── */

// modelsRouter.post('/models/:id/examples/bulk', async (req, res, next) => {
//   try {
//     const row = await findById(req.params.id);
//     if (!row) return res.status(404).json({ error: 'model not found' });

//     const items = Array.isArray(req.body?.items) ? req.body.items : [];
//     if (!items.length) return res.status(400).json({ error: 'items[] required' });

//     const out = await bulkInsertTraining(items, { forceModelId: req.params.id });
//     res.status(201).json(out);
//   } catch (e) { next(e); }
// });

/* ────────────────────────────────────────────────────────── */
/*  POST /models/test-chat                                     */
/*  Ad-hoc chat against any Ollama tag with optional system    */
/*  prompt + parameter overrides. Used by the Test Chat tab.   */
/* ────────────────────────────────────────────────────────── */

const TestChatBody = z.object({
  model: z.string().min(1),
  messages: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant', 'system']),
        content: z.string(),
      }),
    )
    .min(1),
  system: z.string().optional(),
  options: z.record(z.string(), z.any()).optional(),
});

modelsRouter.post('/models/test-chat', async (req, res, next) => {
  try {
    const { data, error } = validate(TestChatBody, req.body || {});
    if (error) {
      return res.status(400).json({ error: 'invalid_request', issues: error });
    }

    const payload = [];

    // Optional inline system prompt
    if (data.system && data.system.trim()) {
      payload.push({ role: 'system', content: data.system });
    }

    // Sanitize history: only user/assistant, drop any inline system messages
    for (const m of data.messages) {
      if (m.role === 'system') continue;
      if (!m.content) continue;
      payload.push({ role: m.role, content: m.content });
    }

    const result = await chat({
      model: data.model,
      messages: payload,
      options: data.options || {},
      stream: false,
    });

    res.json({
      model: data.model,
      done: !!result?.done,
      message: result?.message ?? { role: 'assistant', content: '' },
    });
  } catch (e) {
    next(e);
  }
});



/* ────────────────────────────────────────────────────────── */
/*  DELETE /models/ollama/:name                                */
/*  Remove a tag directly from Ollama, without touching the    */
/*  registry. Used by the "Local Ollama models" list.          */
/* ────────────────────────────────────────────────────────── */

modelsRouter.delete('/models/ollama/:name', async (req, res, next) => {
  try {
    const raw = req.params.name;
    if (!raw) return res.status(400).json({ error: 'name required' });

    // Guard against path traversal — Ollama tags are simple strings.
    if (!/^[a-zA-Z0-9._:\-/]+$/.test(raw)) {
      return res.status(400).json({ error: 'invalid tag' });
    }

    // Verify the tag exists before attempting removal.
    let installed = [];
    try {
      installed = await listLocal();
    } catch (e) {
      return res.status(502).json({ error: 'ollama_unreachable', message: String(e?.message || e) });
    }

    const matches = (list, needle) =>
      list.some((m) => m.name === needle || m.name.startsWith(`${needle}:`));

    if (!matches(installed, raw)) {
      return res.status(404).json({ error: 'tag_not_installed', name: raw });
    }

    try {
      await remove(raw);
    } catch (e) {
      return res.status(502).json({
        error: 'remove_failed',
        name: raw,
        message: String(e?.message || e),
      });
    }

    // If any ai_models row points at this tag, mark it as not installed.
    try {
      await q(
        `UPDATE ai_models
            SET metadata = jsonb_set(
                  COALESCE(metadata, '{}'::jsonb),
                  '{pushed_tag}',
                  'null'::jsonb,
                  true
                ),
                updated_at = $1
          WHERE model_name = $2 OR name = $2`,
        [now(), raw],
      );
    } catch { /* registry update is best-effort */ }

    res.json({ ok: true, removed: raw });
  } catch (e) { next(e); }
});



/* ────────────────────────────────────────────────────────── */
/*  POST /models/ollama/pull                                   */
/*  Uses pullModel() from ollama.js. Streams a small NDJSON    */
/*  progress envelope to the client while the pull runs.       */
/*                                                             */
/*  Body: { name: string, insecure?: boolean }                 */
/*  Response (NDJSON):                                         */
/*    { status: 'started', name }                              */
/*    { status: 'pulling', name, elapsed_ms }   ← every ~500ms */
/*    { status: 'success', name, already_installed? }          */
/*    { status: 'error', name, message }                       */
/* ────────────────────────────────────────────────────────── */

const PullBody = z.object({
  name: z.string().min(1).max(200),
  insecure: z.coerce.boolean().default(false),
});

modelsRouter.post('/models/ollama/pull', async (req, res, next) => {
  let heartbeat = null;
  const startedAt = Date.now();

  try {
    const parsed = PullBody.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid_request', issues: parsed.error.issues });
    }
    const { name } = parsed.data;

    if (!/^[a-zA-Z0-9._:\-/]+$/.test(name)) {
      return res.status(400).json({ error: 'invalid_tag' });
    }

    // ── Short-circuit if already installed ───────────────
    let local = [];
    try { local = await listLocal(); } catch {}
    const matches = (list, needle) =>
      list.some((m) => m.name === needle || m.name.startsWith(`${needle}:`));
    if (matches(local, name)) {
      res.setHeader('Content-Type', 'application/x-ndjson');
      res.write(JSON.stringify({ status: 'success', name, already_installed: true }) + '\n');
      return res.end();
    }

    // ── Open the streaming response ──────────────────────
    res.setHeader('Content-Type', 'application/x-ndjson');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const write = (obj) => {
      try { res.write(JSON.stringify(obj) + '\n'); } catch { /* client gone */ }
    };

    write({ status: 'started', name });

    // Emit a heartbeat every 500ms so the UI can show elapsed time.
    // (pullModel returns only the final payload; per-layer progress
    // is not available without changing ollama.js.)
    heartbeat = setInterval(() => {
      write({
        status: 'pulling',
        name,
        elapsed_ms: Date.now() - startedAt,
      });
    }, 500);

    let abort = false;
    req.on('close', () => { abort = true; });

    // ── Run the pull ─────────────────────────────────────
    let result;
    try {
      result = await pullModel(name);
    } catch (err) {
      clearInterval(heartbeat);
      heartbeat = null;
      if (!abort) {
        write({
          status: 'error',
          name,
          message: String(err?.message || err),
        });
      }
      return res.end();
    }

    clearInterval(heartbeat);
    heartbeat = null;

    if (abort) return res.end();

    // ── Success ──────────────────────────────────────────
    write({
      status: 'success',
      name,
      ollama_status: result?.status || 'ok',
      elapsed_ms: Date.now() - startedAt,
    });
    res.end();

    // ── Best-effort registry refresh ─────────────────────
    try {
      if (matches(await listLocal().catch(() => []), name)) {
        await q(
          `UPDATE ai_models
              SET metadata = jsonb_set(
                    COALESCE(metadata, '{}'::jsonb),
                    '{pushed_tag}',
                    to_jsonb($1::text),
                    true
                  ),
                  updated_at = $2
            WHERE model_name = $1 OR name = $1`,
          [name, now()],
        );
      }
    } catch { /* best-effort */ }
  } catch (e) {
    if (heartbeat) clearInterval(heartbeat);
    log.error?.('POST /models/ollama/pull failed', e);
    if (!res.headersSent) return next(e);
    try {
      res.write(JSON.stringify({ status: 'error', message: String(e?.message || e) }) + '\n');
      res.end();
    } catch { /* ignore */ }
  }
});

/* ────────────────────────────────────────────────────────── */
/*  GET /models/ollama/suggested                               */
/*  A small curated list of well-known tags that show up in    */
/*  the "Pull" modal as one-click shortcuts.                   */
/* ────────────────────────────────────────────────────────── */

const SUGGESTED = [
  { name: 'llama3.2',                size_hint: '~2 GB',  note: 'Fast general-purpose chat' },
  { name: 'llama3.2:1b',             size_hint: '~1.3 GB', note: 'Very small, low latency' },
  { name: 'llama3.1:8b',             size_hint: '~4.7 GB', note: 'Balanced quality' },
  { name: 'qwen2.5:7b-instruct',     size_hint: '~4.4 GB', note: 'Strong instruction following' },
  { name: 'qwen2.5:3b-instruct',     size_hint: '~1.9 GB', note: 'Fast instruct' },
  { name: 'mistral:7b-instruct',     size_hint: '~4.1 GB', note: 'Classic instruct' },
  { name: 'phi3.5:mini',             size_hint: '~2.2 GB', note: 'Tiny but capable' },
  { name: 'gemma2:2b',               size_hint: '~1.6 GB', note: 'Google, small' },
  { name: 'nomic-embed-text',        size_hint: '~274 MB', note: 'Embedding model (RAG)' },
  { name: 'mxbai-embed-large',       size_hint: '~670 MB', note: 'Embedding model (RAG)' },
];

modelsRouter.get('/models/ollama/suggested', (_req, res) => {
  res.json({ ok: true, suggestions: SUGGESTED });
});
