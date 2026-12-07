// src/routes/training.js
import { Router } from 'express';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { q, one } from '../db.js';
import { id, now } from '../utils/ids.js';
import { embed } from '../ollama.js';
import {
  buildRagDocument,
  buildRagPrefix,
  rerankByIntentChain,
  EMBED_SCHEMA_VERSION,
  inferShapeFromMetadata,
  buildEmbedInput,
  DEFAULT_SHAPE,
  reembedRow,
  buildMetadata,
  resolveShape,
  normalizeTransitions,
  extractIntents,
  normalizeMatch,
} from '../langchain/retrieve.js';

export const trainingRouter = Router();

const zNum = z.coerce.number().finite();

/* ────────────────────────────────────────────────────────── */
/*  Transition shape presets                                   */
/* ────────────────────────────────────────────────────────── */




/* ────────────────────────────────────────────────────────── */
/*  Match configuration (slot-based, with legacy shim)         */
/* ────────────────────────────────────────────────────────── */


const SlotSchema = z
  .object({
    mode: z.enum(['any', 'exact', 'regex', 'fuzzy', 'none']).default('any'),
    value: z.string().nullable().optional(),
    pattern: z.string().optional(),
    caseSensitive: z.boolean().optional(),
    minScore: z.number().min(0).max(1).optional(),
  })
  .partial()
  .optional();




/* ────────────────────────────────────────────────────────── */
/*  Confidence                                                 */
/* ────────────────────────────────────────────────────────── */

const DEFAULT_THRESHOLDS = {
  accept: 0.75,
  retrievalFallback: 0.5,
  clarify: 0.3,
};

const ConfidenceSchema = z
  .object({
    llm: z.number().min(0).max(1).optional(),
    retrieval: z.number().min(0).max(1).optional(),
    agreement: z.number().min(0).max(1).optional(),
    thresholds: z
      .object({
        accept: z.number().min(0).max(1).optional(),
        retrievalFallback: z.number().min(0).max(1).optional(),
        clarify: z.number().min(0).max(1).optional(),
      })
      .optional(),
    decision: z
      .enum(['accept', 'retrieval_fallback', 'clarify', 'scope_fallback'])
      .optional(),
    reason: z.string().optional(),
    scopeMismatch: z.boolean().optional(),
  })
  .optional();

function resolveDecision(conf) {
  const c = conf || {};
  const t = { ...DEFAULT_THRESHOLDS, ...(c.thresholds || {}) };

  if (c.scopeMismatch) return 'scope_fallback';

  const llm = typeof c.llm === 'number' ? c.llm : null;
  const retrieval = typeof c.retrieval === 'number' ? c.retrieval : null;
  const agreement = typeof c.agreement === 'number' ? c.agreement : null;

  if (llm != null && agreement != null && agreement < 0.5) return 'clarify';
  if (llm != null && llm < t.clarify) return 'clarify';
  if (
    retrieval != null &&
    retrieval >= t.retrievalFallback &&
    (llm == null || llm < t.accept)
  ) return 'retrieval_fallback';
  if (
    llm != null &&
    llm >= t.accept &&
    (agreement == null || agreement >= t.accept)
  ) return 'accept';

  return 'clarify';
}

function normalizeConfidence(input) {
  if (!input) return null;
  const out = { ...input };
  out.thresholds = { ...DEFAULT_THRESHOLDS, ...(input.thresholds || {}) };
  out.decision = input.decision || resolveDecision(out);
  return out;
}

/* ────────────────────────────────────────────────────────── */
/*  Transitions                                                */
/* ────────────────────────────────────────────────────────── */




/* ────────────────────────────────────────────────────────── */
/*  List                                                       */
/* ────────────────────────────────────────────────────────── */

trainingRouter.get('/training', async (req, res, next) => {
  try {
    const kind = req.query.kind || null;
    const intent = req.query.intent || null;
    const scope = req.query.scope || null;
    const active = req.query.active;
    const matchMode = req.query.matchMode || null;
    const search = (req.query.q || '').toString().trim();
    const limit = Math.min(Number(req.query.limit) || 200, 1000);
    const offset = Number(req.query.offset) || 0;

    const activeClause =
      active === 'yes' ? 'AND is_active = TRUE'
      : active === 'no' ? 'AND is_active = FALSE'
      : '';

    const matchClause = matchMode
      ? `AND (metadata->'match'->$7->>'mode' = $8)`
      : '';

    const args = matchMode
      ? [kind, intent, scope, search, limit, offset, 'current', matchMode]
      : [kind, intent, scope, search, limit, offset];

    const rows = await q(
      `SELECT id, intent, scope, kind, dialect,
              user_text, response_text, context_text,
              current_intent, prev_intent, next_intent,
              source, source_message_id, quality, is_active,
              metadata, created_at, updated_at,
              (embedding IS NOT NULL) AS has_embedding
         FROM ai_training
        WHERE deleted_at IS NULL
          AND ($1::text IS NULL OR kind = $1)
          AND ($2::text IS NULL OR intent = $2)
          AND ($3::text IS NULL OR scope = $3)
          AND ($4::text = '' OR user_text ILIKE '%'||$4||'%' OR response_text ILIKE '%'||$4||'%')
          ${activeClause}
          ${matchClause}
        ORDER BY quality DESC, created_at DESC
        LIMIT $5 OFFSET $6`,
      args
    );
    res.json(rows);
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  Stats                                                      */
/* ────────────────────────────────────────────────────────── */

trainingRouter.get('/training/stats', async (req, res, next) => {
  try {
    const scope = req.query.scope || null;
    const intent = req.query.intent || null;

    const where = `
      WHERE deleted_at IS NULL
        AND ($1::text IS NULL OR scope = $1)
        AND ($2::text IS NULL OR intent = $2)
    `;
    const args = [scope, intent];
    const weekAgo = Date.now() - 7 * 86400 * 1000;
    const monthAgo = Date.now() - 30 * 86400 * 1000;

    const [
      totals, byKind, byScope, byIntent, bySource, qualityRows, recent, stale, embeds,
      byPrevMatch, byCurrentMatch, byNextMatch, byDecision,
      withPair,
    ] = await Promise.all([
      one(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE is_active)::int AS active,
                COALESCE(AVG(quality),0)::float AS avg_quality
           FROM ai_training ${where}`,
        args
      ),
      q(`SELECT kind AS key, COUNT(*)::int AS n FROM ai_training ${where} GROUP BY kind ORDER BY n DESC`, args),
      q(`SELECT scope AS key, COUNT(*)::int AS n FROM ai_training ${where} GROUP BY scope ORDER BY n DESC`, args),
      q(`SELECT COALESCE(intent,'(unset)') AS key, COUNT(*)::int AS n FROM ai_training ${where}
          GROUP BY COALESCE(intent,'(unset)') ORDER BY n DESC LIMIT 10`, args),
      q(`SELECT source AS key, COUNT(*)::int AS n FROM ai_training ${where} GROUP BY source ORDER BY n DESC`, args),
      q(`SELECT width_bucket(quality, 0, 1.0001, 5) AS b, COUNT(*)::int AS n FROM ai_training ${where}
          GROUP BY b ORDER BY b ASC`, args),
      one(`SELECT COUNT(*)::int AS n FROM ai_training ${where} AND updated_at > $3`, [...args, weekAgo]),
      one(`SELECT COUNT(*)::int AS n FROM ai_training ${where} AND (embedding IS NULL OR updated_at < $3)`, [...args, monthAgo]),
      one(`SELECT COUNT(*)::int AS n FROM ai_training ${where} AND embedding IS NOT NULL`, args),
      q(`SELECT COALESCE(metadata->'match'->'prev'->>'mode','(unset)') AS key, COUNT(*)::int AS n
           FROM ai_training ${where} GROUP BY 1 ORDER BY n DESC`, args),
      q(`SELECT COALESCE(metadata->'match'->'current'->>'mode','(unset)') AS key, COUNT(*)::int AS n
           FROM ai_training ${where} GROUP BY 1 ORDER BY n DESC`, args),
      q(`SELECT COALESCE(metadata->'match'->'next'->>'mode','(unset)') AS key, COUNT(*)::int AS n
           FROM ai_training ${where} GROUP BY 1 ORDER BY n DESC`, args),
      q(`SELECT COALESCE(metadata->'confidence'->>'decision','(unset)') AS key, COUNT(*)::int AS n
           FROM ai_training ${where} GROUP BY 1 ORDER BY n DESC`, args),
      one(
        `SELECT COUNT(*)::int AS n FROM ai_training ${where}
          AND (metadata ? 'prev_intent' OR metadata ? 'current_intent')`,
        args
      ),
    ]);

    const labels = ['0.0–0.2', '0.2–0.4', '0.4–0.6', '0.6–0.8', '0.8–1.0'];
    const buckets = labels.map((label, i) => ({
      label,
      count: qualityRows.find((r) => r.b === i + 1)?.n ?? 0,
    }));

    const toMap = (rows) => Object.fromEntries(rows.map((r) => [r.key, r.n]));
    const total = totals?.total ?? 0;
    const embedded = embeds?.n ?? 0;

    res.json({
      total,
      active: totals?.active ?? 0,
      avg_quality: totals?.avg_quality ?? 0,
      embedded,
      embed_coverage: total ? embedded / total : 0,
      with_pair: withPair?.n ?? 0,
      pair_coverage: total ? (withPair?.n ?? 0) / total : 0,
      by_kind: toMap(byKind),
      by_scope: toMap(byScope),
      by_intent: toMap(byIntent),
      by_source: toMap(bySource),
      by_prev_match: toMap(byPrevMatch),
      by_current_match: toMap(byCurrentMatch),
      by_next_match: toMap(byNextMatch),
      by_decision: toMap(byDecision),
      quality_buckets: buckets,
      recent_7d: recent?.n ?? 0,
      stale_count: stale?.n ?? 0,
    });
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  RAG intent-flow                                            */
/* ────────────────────────────────────────────────────────── */

trainingRouter.get('/training/rag/intent-flow', async (req, res, next) => {
  try {
    const scope = req.query.scope || null;
    const shape = resolveShape({
      prevKey:    req.query.prevKey,
      currentKey: req.query.currentKey,
      nextKey:    req.query.nextKey,
    });

    const safe = (s) => String(s).replace(/[^a-zA-Z0-9_]/g, '');
    const pk = safe(shape.prevKey);
    const ck = safe(shape.currentKey);
    const nk = safe(shape.nextKey);

    const rows = await q(
      `SELECT
         COALESCE(metadata->>'${pk}', '')  AS prev_intent,
         COALESCE(metadata->>'${ck}', intent, '') AS current_intent,
         COALESCE(metadata->>'${nk}', '')  AS next_intent,
         COALESCE(metadata->'match'->'prev'->>'mode', 'any')      AS prev_match,
         COALESCE(metadata->'match'->'current'->>'mode', 'exact') AS current_match,
         COALESCE(metadata->'match'->'next'->>'mode', 'any')      AS next_match,
         COUNT(*)::int AS n
       FROM ai_training
      WHERE deleted_at IS NULL
        AND is_active = TRUE
        AND ($1::text IS NULL OR scope = $1)
      GROUP BY 1, 2, 3, 4, 5, 6
      ORDER BY n DESC
      LIMIT 500`,
      [scope]
    );
    res.json({ shape: { prevKey: pk, currentKey: ck, nextKey: nk }, rows });
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  Body schema                                                */
/* ────────────────────────────────────────────────────────── */

const TrainingBody = z.object({
  intent: z.string().nullable().optional(),
  scope: z.string().default('general'),
  dialect: z.string().default('any'),
  kind: z.enum(['example', 'rag', 'promoted', 'faq', 'feedback']).default('example'),

  user_text: z.string().min(1),
  response_text: z.string().nullable().optional(),
  context_text: z.string().nullable().optional(),

  source: z.string().default('manual'),
  source_message_id: z.string().nullable().optional(),
  quality: zNum.default(1.0),
  is_active: z.coerce.boolean().default(true),
  metadata: z.record(z.string(), z.any()).default({}),

  transitions: z
    .object({
      prevKey: z.string().optional(),
      currentKey: z.string().optional(),
      nextKey: z.string().optional(),
      prev: z.string().nullable().optional(),
      current: z.string().nullable().optional(),
      next: z.string().nullable().optional(),
    })
    .optional(),
  shape: z.string().optional(),

  prev_intent: z.string().nullable().optional(),
  current_intent: z.string().nullable().optional(),
  next_intent: z.string().nullable().optional(),
  from_intent: z.string().nullable().optional(),
  to_intent: z.string().nullable().optional(),

  match: z.union([z.string(), z.record(z.string(), z.any())]).optional(),
  confidence: ConfidenceSchema,
});

/* ────────────────────────────────────────────────────────── */
/*  Insert helper — canonical embed input                      */
/* ────────────────────────────────────────────────────────── */

async function insertTrainingRow(b) {
  const meta = buildMetadata(b);
  const { shape } = normalizeTransitions(b);
  const { prev, current, next } = extractIntents(meta, shape, b.intent);

  const ragPrefix = buildRagPrefix({
    scope: b.scope,
    kind: b.kind,
    prevIntent: prev,
    currentIntent: current,
    nextIntent: next,
  });

  const embedText = buildEmbedInput({
    kind: b.kind,
    scope: b.scope,
    intent: b.intent,
    user_text: b.user_text,
    context_text: b.context_text,
    response_text: b.response_text,
    metadata: meta,
    shape,
  });

  const vec = await embed(embedText);
  const rowId = id('trn');
  const t = now();

  await q(
    `INSERT INTO ai_training
       (id, intent, scope, dialect, kind,
        user_text, response_text, context_text,
        prev_intent, current_intent, next_intent, rag_prefix, embed_text,
        embedding,
        source, source_message_id, quality, is_active,
        metadata, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,
             $6,$7,$8,
             $9,$10,$11,$12,$13,
             $14::vector,
             $15,$16,$17,$18,
             $19::jsonb,$20,$20)`,
    [
      rowId,
      b.intent ?? null,
      b.scope,
      b.dialect,
      b.kind,
      b.user_text,
      b.response_text ?? null,
      b.context_text ?? null,
      prev,
      current,
      next,
      ragPrefix,
      embedText,
      `[${vec.vector.join(',')}]`,
      b.source,
      b.source_message_id ?? null,
      b.quality,
      b.is_active,
      JSON.stringify(meta),
      t,
    ]
  );
  return rowId;
}

/* ────────────────────────────────────────────────────────── */
/*  Create single / bulk                                       */
/* ────────────────────────────────────────────────────────── */

trainingRouter.post('/training', async (req, res, next) => {
  try {
    const b = TrainingBody.parse(req.body);
    const rowId = await insertTrainingRow(b);
    const row = await one(
      `SELECT id, intent, scope, kind, user_text, response_text, metadata, created_at
         FROM ai_training WHERE id=$1`,
      [rowId]
    );
    res.status(201).json(row);
  } catch (e) { next(e); }
});

trainingRouter.post('/training/bulk', async (req, res, next) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!items.length) return res.status(400).json({ error: 'items[] required' });

    const created = [];
    const skipped = [];
    for (let i = 0; i < items.length; i++) {
      let b;
      try { b = TrainingBody.parse(items[i]); }
      catch (err) { skipped.push({ index: i, error: err.message }); continue; }
      try { created.push(await insertTrainingRow(b)); }
      catch (err) { skipped.push({ index: i, error: err.message }); }
    }

    res.status(201).json({ created: created.length, ids: created, skipped });
  } catch (e) {
    console.error('[training/bulk]', e);
    next(e);
  }
});

/* ────────────────────────────────────────────────────────── */
/*  Bulk sequence seed                                         */
/* ────────────────────────────────────────────────────────── */

trainingRouter.post('/training/bulk-sequence', async (req, res, next) => {
  try {
    const {
      scope = 'general',
      dialect = 'any',
      quality = 1.0,
      match: defaultMatch = null,
      shape = 'prev_next',
      transitions = [],
      kind = 'rag',
    } = req.body || {};

    if (!Array.isArray(transitions) || !transitions.length) {
      return res.status(400).json({ error: 'transitions[] required' });
    }

    const created = [];
    const skipped = [];

    for (let i = 0; i < transitions.length; i++) {
      const step = transitions[i] || {};
      const body = {
        kind,
        scope,
        dialect,
        quality,
        intent: step.current ?? null,
        user_text: step.user_text,
        context_text: step.context_text ?? null,
        shape,
        transitions: {
          prev: step.prev ?? null,
          current: step.current ?? null,
          next: step.next ?? null,
        },
        match: step.match ?? defaultMatch ?? {
          prev: { mode: 'exact' },
          current: { mode: 'exact' },
          next: { mode: 'any' },
        },
        metadata: step.metadata ?? {},
      };
      try {
        const parsed = TrainingBody.parse(body);
        created.push(await insertTrainingRow(parsed));
      } catch (err) {
        skipped.push({ index: i, error: err.message });
      }
    }

    res.status(201).json({ created: created.length, ids: created, skipped });
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  Update                                                     */
/* ────────────────────────────────────────────────────────── */

trainingRouter.patch('/training/:id', async (req, res, next) => {
  try {
    const b = req.body || {};
    const allowed = [
      'intent', 'scope', 'dialect', 'kind',
      'user_text', 'response_text', 'context_text',
      'source', 'source_message_id', 'quality', 'is_active', 'metadata',
    ];
    const jsonbCols = new Set(['metadata']);

    const fields = [];
    const values = [];
    let i = 1;

    const cur = await one(
      `SELECT user_text, context_text, kind, intent, metadata
         FROM ai_training WHERE id=$1 AND deleted_at IS NULL`,
      [req.params.id]
    );
    if (!cur) return res.status(404).json({ error: 'not found' });

    let curMeta = cur.metadata ?? {};
    if (typeof curMeta === 'string') {
      try { curMeta = JSON.parse(curMeta); } catch { curMeta = {}; }
    }

    for (const k of allowed) {
      if (!(k in b)) continue;
      fields.push(`${k}=$${i++}${jsonbCols.has(k) ? '::jsonb' : ''}`);
      values.push(jsonbCols.has(k) ? JSON.stringify(b[k] ?? {}) : b[k]);
    }

    const hasTransitions =
      !!b.transitions ||
      !!b.shape ||
      'prev_intent' in b || 'current_intent' in b || 'next_intent' in b ||
      'from_intent' in b || 'to_intent' in b;

    const hasMatch = 'match' in b;
    const hasConfidence = 'confidence' in b;

    let nextMetadata = curMeta;
    if (hasTransitions || b.metadata || hasMatch || hasConfidence) {
      nextMetadata = {
        ...curMeta,
        ...(b.metadata ?? {}),
      };

      if (hasTransitions) {
        const { shape, prev, current, next } = normalizeTransitions({
          ...b,
          intent: 'intent' in b ? b.intent : cur.intent,
          metadata: nextMetadata,
        });

        const put = (key, val) => {
          if (val !== undefined && val !== null && val !== '') nextMetadata[key] = val;
          else delete nextMetadata[key];
        };

        put(shape.prevKey, prev);
        put(shape.currentKey, current || b.intent || cur.intent);
        put(shape.nextKey, next);
      } else {
        const effectiveIntent = 'intent' in b ? b.intent : cur.intent;
        if (!nextMetadata.current_intent && effectiveIntent) {
          nextMetadata.current_intent = effectiveIntent;
        }
      }

      if (hasMatch) {
        nextMetadata.match = normalizeMatch(b.match);
      }
      if (hasConfidence) {
        nextMetadata.confidence = normalizeConfidence(b.confidence);
      }

      if (!fields.some((f) => f.startsWith('metadata='))) {
        fields.push(`metadata=$${i++}::jsonb`);
        values.push(JSON.stringify(nextMetadata));
      } else {
        const idx = fields.findIndex((f) => f.startsWith('metadata='));
        values[idx] = JSON.stringify(nextMetadata);
      }
    }

    const newKind = b.kind ?? cur.kind;
    const newUserText = b.user_text ?? cur.user_text;
    const newContextText = b.context_text ?? cur.context_text;
    const newResponseText = b.response_text ?? null;
    const newScope = b.scope ?? null;
    const newIntent = 'intent' in b ? b.intent : cur.intent;

    const embedInputChanged =
      newUserText !== cur.user_text ||
      newContextText !== cur.context_text ||
      newKind !== cur.kind ||
      hasTransitions ||
      hasMatch;

    if (embedInputChanged) {
      const embedText = buildEmbedInput({
        kind: newKind,
        scope: newScope,
        intent: newIntent,
        user_text: newUserText,
        context_text: newContextText,
        response_text: newResponseText,
        metadata: nextMetadata,
      });
      const vec = await embed(embedText);

      const shape = inferShapeFromMetadata(nextMetadata);
      const intents = extractIntents(nextMetadata, shape, newIntent);
      const ragPrefix = buildRagPrefix({
        scope: newScope || 'general',
        kind: newKind,
        prevIntent: intents.prev,
        currentIntent: intents.current,
        nextIntent: intents.next,
      });

      fields.push(`rag_prefix=$${i++}`);
      values.push(ragPrefix);

      fields.push(`embed_text=$${i++}`);
      values.push(embedText);

      fields.push(`embedding=$${i++}::vector`);
      values.push(`[${vec.vector.join(',')}]`);
    }

    if (!fields.length) return res.status(400).json({ error: 'no valid fields' });

    values.push(now(), req.params.id);
    await q(
      `UPDATE ai_training SET ${fields.join(', ')}, updated_at=$${i}
         WHERE id=$${i + 1} AND deleted_at IS NULL`,
      values
    );

    const row = await one(
      `SELECT id, intent, scope, kind, user_text, response_text,
              context_text, metadata, updated_at
         FROM ai_training WHERE id=$1`,
      [req.params.id]
    );
    res.json(row);
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  Soft delete                                                */
/* ────────────────────────────────────────────────────────── */

trainingRouter.delete('/training/:id', async (req, res, next) => {
  try {
    await q(
      `UPDATE ai_training SET deleted_at=$1, updated_at=$1
        WHERE id=$2 AND deleted_at IS NULL`,
      [now(), req.params.id]
    );
    res.status(204).end();
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  Re-embed single                                            */
/* ────────────────────────────────────────────────────────── */


trainingRouter.post('/training/:id/reembed', async (req, res, next) => {
  try {
    const shape = req.body?.shape
      ? resolveShape(req.body.shape)
      : req.body?.transitions
        ? resolveShape(req.body.transitions)
        : null;

    const result = await reembedRow(req.params.id, { shape });
    res.json({ ok: true, ...result });
  } catch (e) { next(e); }
});



/* ────────────────────────────────────────────────────────── */
/*  Reindex helpers                                            */
/* ────────────────────────────────────────────────────────── */

/**
 * Shared reindex worker for one row. Returns true on success,
 * throws on failure. Single source of truth for single + bulk.
 */
async function reindexRow(r, { queryShape = null } = {}) {
  let meta = r.metadata ?? {};
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch { meta = {}; }
  }

  const shape = queryShape ?? inferShapeFromMetadata(meta);

  const embedText = buildEmbedInput({
    kind: r.kind,
    scope: r.scope,
    intent: r.intent,
    user_text: r.user_text,
    context_text: r.context_text,
    response_text: r.response_text,
    metadata: meta,
    shape,
  });

  const { prev, current, next } = extractIntents(meta, shape, r.intent);
  const ragPrefix = buildRagPrefix({
    scope: r.scope,
    kind: r.kind,
    prevIntent: prev,
    currentIntent: current,
    nextIntent: next,
  });

  const vec = await embed(embedText);
  await q(
    `UPDATE ai_training
        SET embedding=$1::vector,
            embed_text=$2,
            rag_prefix=$3,
            updated_at=$4
      WHERE id=$5`,
    [`[${vec.vector.join(',')}]`, embedText, ragPrefix, now(), r.id]
  );
}

/**
 * Build the WHERE + params for a reindex selection. Shared by
 * stream + non-streaming endpoints so both honour the same
 * filters identically.
 */
function buildReindexSelection({
  kind = null,
  intent = null,
  scope = null,
  search = '',
  active = '',
  ids = null,
}) {
  const activeClause =
    active === 'yes' ? 'AND is_active = TRUE'
    : active === 'no' ? 'AND is_active = FALSE'
    : '';

  const useIds = Array.isArray(ids) && ids.length > 0;
  const args = [kind, intent, scope, String(search).trim()];
  let idClause = '';
  if (useIds) {
    args.push(ids);
    idClause = `AND id = ANY($${args.length}::text[])`;
  }
  console.log(kind, 'KINDD')
  const sql = `
    SELECT id, user_text, response_text, context_text, scope, kind, intent, metadata
      FROM ai_training
     WHERE deleted_at IS NULL
       AND ($1::text IS NULL OR kind = $1)
       AND ($2::text IS NULL OR intent = $2)
       AND ($3::text IS NULL OR scope = $3)
       AND ($4::text = '' OR user_text ILIKE '%'||$4||'%' OR response_text ILIKE '%'||$4||'%')
       ${activeClause}
       ${idClause}
     ORDER BY updated_at ASC
  `;
  return { sql, args };
}

/* ────────────────────────────────────────────────────────── */
/*  Bulk reindex — streaming (SSE)                             */
/* ────────────────────────────────────────────────────────── */

trainingRouter.get('/training/reindex/stream', async (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  let closed = false;
  let aborted = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    try { res.end(); } catch { /* ignore */ }
  };

  const send = (event, payload) => {
    if (closed || res.writableEnded) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {
      aborted = true;
      cleanup();
    }
  };

  const heartbeat = setInterval(() => {
    if (closed || res.writableEnded) return;
    try { res.write(': ping\n\n'); } catch { aborted = true; cleanup(); }
  }, 15000);

  req.on('close', () => { aborted = true; cleanup(); });
  req.on('error', () => { aborted = true; cleanup(); });
  res.on('error', () => { aborted = true; cleanup(); });
  let kind = req.query.kind;
  try {
    // ---- resolve shape once for the whole run ----
    let queryShape = null;
    
    try {
      // console.log(req.query, 'QUEERTYYY')
      if (req.query.shape) {
        queryShape = resolveShape(req.query.shape);
      } else if (req.query.prevKey || req.query.currentKey || req.query.nextKey) {
        queryShape = resolveShape({
          prevKey:    req.query.prevKey,
          currentKey: req.query.currentKey,
          nextKey:    req.query.nextKey,
        });
      }
    } catch (e) {
      send('error', { error: `invalid shape: ${e?.message || e}` });
      return cleanup();
    }

    const idsParam = (req.query.ids || '').toString().trim();
    const ids = idsParam
      ? idsParam.split(',').map((s) => s.trim()).filter(Boolean)
      : null;

    // Expand the SELECT to include the columns reembedRow needs so we don't
    // hit the DB again per row.
    const { sql, args } = buildReindexSelection({
      kind: kind === 'knowledge' ? 'rag' : kind || null,
      intent: req.query.intent || null,
      scope:  req.query.scope  || null,
      search: (req.query.q || '').toString(),
      active: req.query.active,
      ids,
      columns: [
        'id', 'user_text', 'response_text', 'context_text',
        'scope', 'kind', 'intent', 'metadata',
        'prev_intent', 'current_intent', 'next_intent',
      ],
    });

    const rows = await q(sql, args);
    console.log(rows, sql, args,'slqq')
    const total = rows.length;
    let done = 0;
    let failed = 0;

    send('progress', { total, done, failed, finished: false, aborted: false });

    if (!total) {
      send('done', { total, done, failed, finished: true, aborted: false });
      return cleanup();
    }

    const CONCURRENCY = 4;

    for (let i = 0; i < rows.length && !aborted; i += CONCURRENCY) {
      const batch = rows.slice(i, i + CONCURRENCY);

      const results = await Promise.all(
        batch.map(async (r) => {
          if (aborted) return { id: r.id, skipped: true };
          try {
            // SAME pipeline as POST /training/:id/reembed
            await reembedRow(r.id, { shape: queryShape, row: r, kind });
            return { id: r.id, ok: true };
          } catch (err) {
            console.error('[bulk-reembed] failed for', r.id, err?.message);
            return { id: r.id, ok: false, error: err?.message || String(err) };
          }
        })
      );

      if (aborted) break;

      for (const r of results) {
        if (r.skipped) continue;
        if (r.ok) done++; else failed++;
      }

      const last = results[results.length - 1];
      send('progress', {
        total, done, failed,
        current: last?.id ?? null,
        finished: false,
        aborted: false,
      });
    }

    send('done', { total, done, failed, finished: !aborted, aborted });
    cleanup();
  } catch (e) {
    send('error', { error: e?.message || 'bulk reembed failed' });
    cleanup();
  }
});

/* ────────────────────────────────────────────────────────── */
/*  Bulk reindex — non-streaming (blocking)                    */
/* ────────────────────────────────────────────────────────── */

trainingRouter.post('/training/reindex', async (req, res, next) => {
  try {
    const {
      kind = null, intent = null, scope = null,
      q: search = '', active = '', ids = null,
      shape = null, transitions = null,
    } = req.body || {};

    const bodyShape = transitions
      ? resolveShape(transitions)
      : shape
        ? resolveShape(shape)
        : null;

    const { sql, args } = buildReindexSelection({
      kind,
      intent,
      scope,
      search,
      active,
      ids,
    });

    const rows = await q(sql, args);

    let done = 0;
    let failed = 0;
    const failures = [];
    const CONCURRENCY = 4;

    for (let i = 0; i < rows.length; i += CONCURRENCY) {
      const batch = rows.slice(i, i + CONCURRENCY);
      await Promise.all(
        batch.map(async (r) => {
          try {
            await reindexRow(r, { queryShape: bodyShape });
            done++;
          } catch (err) {
            failed++;
            failures.push({ id: r.id, error: err?.message || String(err) });
          }
        })
      );
    }

    res.json({ total: rows.length, done, failed, failures });
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  Report                                                     */
/* ────────────────────────────────────────────────────────── */

trainingRouter.get('/training/report', async (req, res) => {
  const { scope, intent } = req.query;
  const filters = [`deleted_at IS NULL`];
  const vals = [];
  let i = 1;
  if (scope)  { filters.push(`scope = $${i++}`);  vals.push(scope); }
  if (intent) { filters.push(`intent = $${i++}`); vals.push(intent); }

  const rows = await q(
    `SELECT scope, intent,
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE is_active)::int AS active,
            COUNT(*) FILTER (WHERE NOT is_active)::int AS inactive,
            COUNT(*) FILTER (WHERE kind = 'promoted')::int AS promoted,
            COUNT(*) FILTER (WHERE kind = 'example')::int AS example,
            COUNT(*) FILTER (WHERE kind = 'rag')::int AS rag,
            COUNT(*) FILTER (WHERE kind = 'faq')::int AS faq,
            COUNT(*) FILTER (WHERE kind = 'feedback')::int AS feedback,
            COALESCE(AVG(quality), 0)::numeric AS avg_quality,
            MAX(updated_at) AS last_updated
       FROM ai_training
      WHERE ${filters.join(' AND ')}
      GROUP BY scope, intent
      ORDER BY scope, intent`,
    vals,
  );

  return res.json({ ok: true, report: rows });
});

/* ────────────────────────────────────────────────────────── */
/*  Slot match evaluator                                       */
/* ────────────────────────────────────────────────────────── */

function slotMatches(slot, rowValue, wantValue, userText) {
  const s = slot || { mode: 'any' };
  const mode = s.mode || 'any';
  const a = rowValue ?? '';
  const b = s.value ?? wantValue ?? '';

  switch (mode) {
    case 'none':  return true;
    case 'any':   return true;
    case 'exact': return a === b;
    case 'regex': {
      if (!s.pattern) return false;
      try {
        const flags = s.caseSensitive ? '' : 'i';
        return new RegExp(s.pattern, flags).test(a || userText || '');
      } catch { return false; }
    }
    case 'fuzzy': {
      const score = jaroWinkler(
        String(a).toLowerCase(),
        String(b || userText || '').toLowerCase(),
      );
      return score >= (s.minScore ?? 0.8);
    }
    default: return true;
  }
}

function rowMatches(match, row, meta, shape, ctx) {
  const m = normalizeMatch(match);
  const prev = meta[shape.prevKey] ?? null;
  const curr = meta[shape.currentKey] ?? row.intent ?? null;
  const next = meta[shape.nextKey] ?? null;

  const prevOk = slotMatches(m.prev, prev, ctx.prev_intent, ctx.user_text);
  const currOk = slotMatches(m.current, curr, ctx.current_intent, ctx.user_text);
  const nextOk = slotMatches(m.next, next, ctx.next_intent, ctx.user_text);

  const orFlag = match && typeof match === 'object' && match.or === true;
  const intentOk = orFlag
    ? (prevOk || currOk) && nextOk
    : prevOk && currOk && nextOk;

  if (!intentOk) return false;

  if (m.requireText && ctx.user_text) {
    if ((m.textMinScore ?? 0.8) > 0) {
      const score = jaroWinkler(
        String(row.user_text || '').toLowerCase(),
        String(ctx.user_text).toLowerCase(),
      );
      if (score < (m.textMinScore ?? 0.8)) return false;
    }
  }

  return true;
}

function jaroWinkler(a, b) {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  if (a === b) return 1;

  const matchWindow = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const aFlags = new Array(a.length).fill(false);
  const bFlags = new Array(b.length).fill(false);
  let matches = 0;

  for (let i = 0; i < a.length; i++) {
    const lo = Math.max(0, i - matchWindow);
    const hi = Math.min(b.length - 1, i + matchWindow);
    for (let j = lo; j <= hi; j++) {
      if (bFlags[j]) continue;
      if (a[i] !== b[j]) continue;
      aFlags[i] = true; bFlags[j] = true; matches++; break;
    }
  }
  if (!matches) return 0;

  let t = 0, k = 0;
  for (let i = 0; i < a.length; i++) {
    if (!aFlags[i]) continue;
    while (!bFlags[k]) k++;
    if (a[i] !== b[k]) t++;
    k++;
  }
  t /= 2;

  const jaro =
    (matches / a.length + matches / b.length + (matches - t) / matches) / 3;

  let prefix = 0;
  for (let i = 0; i < Math.min(4, a.length, b.length); i++) {
    if (a[i] === b[i]) prefix++;
    else break;
  }
  return jaro + prefix * 0.1 * (1 - jaro);
}

/* ────────────────────────────────────────────────────────── */
/*  Match search — vector + structural rerank                  */
/* ────────────────────────────────────────────────────────── */

trainingRouter.post('/training/match', async (req, res, next) => {
  try {
    const {
      scope = null,
      kind = null,
      prev_intent = null,
      current_intent = null,
      next_intent = null,
      user_text = null,
      k = 5,
      embed: doEmbed = true,
    } = req.body || {};

    let vecLiteral = null;
    if (doEmbed && user_text) {
      const v = await embed(user_text);
      vecLiteral = `[${v.vector.join(',')}]`;
    }

    const candidates = await q(
      `SELECT id, intent, scope, kind, user_text, context_text, metadata, quality,
              prev_intent, current_intent, next_intent,
              ${vecLiteral ? `(embedding <=> $1::vector) AS distance` : `NULL::float AS distance`}
         FROM ai_training
        WHERE deleted_at IS NULL
          AND is_active = TRUE
          AND ($2::text IS NULL OR scope = $2)
          AND ($3::text IS NULL OR kind = $3)
          AND ($4::text IS NULL OR current_intent = $4 OR intent = $4)
        ORDER BY quality DESC
        LIMIT 200`,
      vecLiteral
        ? [vecLiteral, scope, kind, current_intent]
        : [scope, kind, current_intent]
    );

    const ranked = vecLiteral
      ? rerankByIntentChain(candidates, { prevIntent: prev_intent, currentIntent: current_intent, nextIntent: next_intent })
      : candidates;

    const rows = [];
    for (const c of ranked) {
      let meta = c.metadata ?? {};
      if (typeof meta === 'string') {
        try { meta = JSON.parse(meta); } catch { meta = {}; }
      }
      const shape = inferShapeFromMetadata(meta);
      if (rowMatches(meta.match, c, meta, shape, {
        prev_intent, current_intent, next_intent, user_text, scope,
      })) {
        rows.push({
          ...c,
          match: normalizeMatch(meta.match),
          decision: meta.confidence?.decision ?? null,
        });
      }
      if (rows.length >= k) break;
    }

    res.json({ candidates: candidates.length, returned: rows.length, rows });
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  Confidence resolve                                         */
/* ────────────────────────────────────────────────────────── */

trainingRouter.post('/training/confidence/resolve', async (req, res, next) => {
  try {
    const input = req.body || {};
    const decision = resolveDecision(input);
    res.json({
      decision,
      thresholds: { ...DEFAULT_THRESHOLDS, ...(input.thresholds || {}) },
    });
  } catch (e) { next(e); }
});

/* ────────────────────────────────────────────────────────── */
/*  Bulk delete / activate / reindex trigger                   */
/* ────────────────────────────────────────────────────────── */

trainingRouter.post('/training/bulk-delete', async (req, res, next) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const hard = !!req.body?.hard;
    if (!ids.length) return res.json({ ok: true, total: 0, deleted: 0, failed: 0 });

    const ts = now();
    let deleted = 0;
    let failed = 0;

    for (const rowId of ids) {
      try {
        if (hard) await q(`DELETE FROM ai_training WHERE id = $1`, [rowId]);
        else await q(
          `UPDATE ai_training SET deleted_at = $1, updated_at = $1
            WHERE id = $2 AND deleted_at IS NULL`,
          [ts, rowId],
        );
        deleted++;
      } catch { failed++; }
    }
    res.json({ ok: true, total: ids.length, deleted, failed });
  } catch (e) { next(e); }
});

trainingRouter.post('/training/bulk-active', async (req, res, next) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const isActive = !!req.body?.is_active;
    if (!ids.length) return res.json({ ok: true, total: 0, updated: 0, failed: 0 });

    const ts = now();
    await q(
      `UPDATE ai_training
          SET is_active = $1, updated_at = $2
        WHERE id = ANY($3::text[]) AND deleted_at IS NULL`,
      [isActive, ts, ids],
    );
    res.json({ ok: true, total: ids.length, updated: ids.length, failed: 0 });
  } catch (e) { next(e); }
});

trainingRouter.post('/training/bulk-reindex', async (req, res, next) => {
  try {
    const { kind, intent, scope, active, ids } = req.body || {};
    const { sql, args } = buildReindexSelection({
      kind: kind || null,
      intent: intent || null,
      scope: scope || null,
      search: '',
      active: active || '',
      ids: Array.isArray(ids) ? ids : null,
    });

    const countRow = await one(
      `SELECT COUNT(*)::int AS c FROM (${sql}) t`,
      args,
    );
    const queued = countRow?.c ?? 0;

    const s = new URLSearchParams();
    Object.entries(req.body || {}).forEach(([k, v]) => {
      if (v == null || v === '') return;
      if (k === 'transitions' && typeof v === 'object') {
        if (v.prevKey)    s.set('prevKey', String(v.prevKey));
        if (v.currentKey) s.set('currentKey', String(v.currentKey));
        if (v.nextKey)    s.set('nextKey', String(v.nextKey));
        return;
      }
      if (k === 'ids' && Array.isArray(v)) {
        if (v.length) s.set('ids', v.join(','));
        return;
      }
      s.set(k, String(v));
    });
    const stream_url = `/api/training/reindex/stream${s.toString() ? `?${s}` : ''}`;

    res.json({ ok: true, queued, stream_url });
  } catch (e) { next(e); }
});
