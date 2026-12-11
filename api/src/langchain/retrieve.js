// src/workflow/retrieve.js
'use strict';

import {one, q } from '../db.js';
import { embed } from '../ollama.js';
import { config } from '../config.js';
import { normalizeRuntimeSettings } from './runtimeSettings.js';
import { id, now } from '../utils/ids.js';
import { feedbackWeight } from '../memory/usage.js';
import { turnSql } from '../turns/turnRecord.js';



/* ────────────────────────────────────────────────────────── */
/*  Constants                                                  */
/* ────────────────────────────────────────────────────────── */

// Bumped because (a) query embeddings now use the canonical
// document format, and (b) chain-aware reranking is now applied.
// Run the re-embed routine (below) once against existing rows.

const SENTINEL = 'any';
const SLOT_BLOCK_MAX_CHARS = 400;
export const EMBED_SCHEMA_VERSION = 2;




/* ────────────────────────────────────────────────────────── */
/*  searchRag — unified raw-search helper                       */
/*  Used by POST /rag/search and the playground probe.          */
/*  Returns the full rich shape the frontend expects.           */
/* ────────────────────────────────────────────────────────── */


const DEFAULT_SLOT = { mode: 'any' };
const DEFAULT_CURRENT_SLOT = { mode: 'exact' };
const SLOT_MODES = new Set(['any', 'exact', 'regex', 'fuzzy', 'none']);

const SEARCH_FEEDBACK_W      = 1.15;
const SEARCH_PROMOTED_W      = 1.10;
const RETRIEVABLE_KINDS       = ['promoted', 'knowledge', 'rag', 'faq', 'example'];
const KNOWLEDGE_KINDS         = new Set(['knowledge', 'rag', 'faq']);

export const DEFAULT_SHAPE = {
  prevKey: 'prev_intent',
  currentKey: 'current_intent',
  nextKey: 'next_intent',
};

export const SHAPE_PRESETS = {
  prev_next:     { prevKey: 'prev_intent',   currentKey: 'current_intent', nextKey: 'next_intent' },
  from_to:       { prevKey: 'from_intent',   currentKey: 'current_intent', nextKey: 'to_intent' },
  source_target: { prevKey: 'source_intent', currentKey: 'current_intent', nextKey: 'target_intent' },
  before_after:  { prevKey: 'before_intent', currentKey: 'current_intent', nextKey: 'after_intent' },
  entry_exit:    { prevKey: 'entry_intent',  currentKey: 'current_intent', nextKey: 'exit_intent' },
};



async function embedVector(text, model = null) {
  const result = await embed(String(text || '').trim(), model || config.embedModel);
  const vector = Array.isArray(result) ? result : result?.vector;
  if (!Array.isArray(vector) || !vector.length || vector.some((value) => !Number.isFinite(Number(value)))) {
    const error = new Error('RAG embedding returned no valid vector');
    error.code = 'RAG_EMBEDDING_INVALID';
    throw error;
  }
  return { vector: vector.map(Number), model: result?.model || model || config.embedModel };
}





/* The three canonical kinds this pipeline cares about. */
export const RAG_KINDS = Object.freeze({
  PROMOTED: 'promoted',
  KNOWLEDGE: 'rag',
  EXAMPLE: 'example',
});


/* ────────────────────────────────────────────────────────── */
/*  retrieveContext — fetches all three kinds in one round      */
/* ────────────────────────────────────────────────────────── */
export async function retrieveContext({
  userText,
  scope = 'general',
  prevIntent = null,
  currentIntent = null,
  slots = null,
  settings = {},
  entry = false,
  kind,
  // The Intent an approval check is testing: only its Turns may see the rows awaiting that check.
  candidate = null,
}) {
  const t0 = Date.now();
  const runtime = normalizeRuntimeSettings(settings, config);
  const transitionFrom = currentIntent || prevIntent || null;

  const embedText = buildEmbedInput({
      user_text: userText,
      kind,
      scope: scope,
      intent: currentIntent,
  });
  let embedded;
  try { embedded = await embedVector(embedText, runtime.embedModel); } catch (error) {
    return { ok: false, error: error.message, promoted: [], knowledge: [], examples: [], nextIntentCandidates: [], prefix: buildRagPrefix({ scope, prevIntent, currentIntent, slots }), query: { user_text: userText, scope, prev_intent: prevIntent, current_intent: currentIntent, embed_text: embedText }, embed: { model: runtime.embedModel, dimensions: 0 }, metrics: { total: Date.now() - t0, schema_version: EMBED_SCHEMA_VERSION } };
  }
  const vector = embedded.vector;
  const vectorLiteral = `[${vector.join(',')}]`;

  const neighbors = Math.max(1, Math.min(50, runtime.ragNeighbors));
  const minScore  = Math.max(0, Math.min(1, runtime.ragMinScore));
  const perKind   = Math.max(1, Math.min(12, runtime.ragExamples));
  const fetchLim  = Math.max(neighbors * 3, perKind);

  /* ── Pass 1: broad vector search (all kinds) ───────────── */
  const t1 = Date.now();
  const rawBroad = await q(
    `SELECT id, intent, scope, kind, dialect, memory_type, content,
            prev_intent, current_intent, next_intent,
            user_text, response_text, context_text,
            embed_text, rag_prefix,
            quality, source, metadata,
            embedding IS NOT NULL AS has_embedding,
            1 - (embedding <=> $1::vector) AS score
       FROM ai_training
      WHERE is_active = TRUE
        AND deleted_at IS NULL
        AND embedding IS NOT NULL
        AND ($5::boolean OR scope = $2 OR scope = 'general')
        -- An entry turn (nothing pending) may move to any intent, so its examples
        -- must not be limited to the transitions out of the last intent.
        AND ($5::boolean OR $6::text IS NULL OR prev_intent = $6 OR prev_intent = 'any' OR prev_intent IS NULL)
        AND ($5::boolean OR $7::text IS NULL OR current_intent = $7 OR current_intent = 'any' OR current_intent IS NULL)
        AND kind = ANY($4::text[])
        AND (metadata->>'awaiting_check' IS NULL OR metadata->>'awaiting_check' = $8)
      ORDER BY embedding <=> $1::vector
      LIMIT $3`,
    [vectorLiteral, scope, fetchLim, RETRIEVABLE_KINDS, entry, prevIntent, currentIntent, candidate],
  );
  const broadRows = ((rawBroad.rows || rawBroad) ?? [])
    .filter((r) => Number(r.score) >= minScore);

  /* ── Pass 2: chain-matched transition rows. Promoted rows are the
   * classifier's strongest next-intent signal; examples remain useful for
   * composer behavior, so both are chain-filtered before kind separation. */
  let chainRows = [];
  if (prevIntent) {
    const rawChain = await q(
      `SELECT id, intent, scope, kind, dialect, memory_type, content,
              prev_intent, current_intent, next_intent,
              user_text, response_text, context_text,
              embed_text, rag_prefix,
              quality, source, metadata,
              embedding IS NOT NULL AS has_embedding,
              1 - (embedding <=> $1::vector) AS score
         FROM ai_training
        WHERE is_active = TRUE
          AND deleted_at IS NULL
          AND embedding IS NOT NULL
        AND kind IN ('promoted', 'example')
          AND prev_intent = $2
          AND current_intent = $6
          AND ($5::boolean OR scope = $3 OR scope = 'general')
          AND (metadata->>'awaiting_check' IS NULL OR metadata->>'awaiting_check' = $7)
        ORDER BY embedding <=> $1::vector
        LIMIT $4`,
        [vectorLiteral, prevIntent, scope, neighbors, entry, currentIntent, candidate],
    );
    chainRows = ((rawChain.rows || rawChain) ?? [])
      .filter((r) => Number(r.score) >= Math.max(minScore * 0.5, 0.05));
  }
  const query_ms = Date.now() - t1;

  /* ── Merge + dedupe ─────────────────────────────────────── */
  const byId = new Map();
  for (const r of [...broadRows, ...chainRows]) {
    if (!r?.id) continue;
    const existing = byId.get(r.id);
    if (!existing || Number(r.score) > Number(existing.score)) byId.set(r.id, r);
  }
  const merged = [...byId.values()];

  /* ── Split by kind ──────────────────────────────────────── */
  const promoted  = [];
  const knowledge = [];
  const examples  = [];

  for (const r of merged) {
    const shaped = shapeRow(r, transitionFrom);
    const bucket = memoryBucket(r);
    if (bucket === 'knowledge' && !knowledgeIsCurrent(r)) continue;
    if (bucket === 'promoted') promoted.push(shaped);
    else if (bucket === 'knowledge') knowledge.push(shaped);
    else if (bucket === 'example') examples.push(shaped);
  }

  /* ── Rerank each kind independently so one kind cannot crowd out another. */
  // Ratings of the replies each row shaped move it up or down within its own kind.
  const weights = await memoryFeedbackWeights([...promoted, ...knowledge, ...examples].map(({ id }) => id));
  const rerankedPromoted = rankContextRows(promoted, transitionFrom, weights);
  const rerankedKnowledge = rankContextRows(knowledge, transitionFrom, weights);
  const rerankedExamples = rerankByIntentChain(examples, {
    currentIntent: transitionFrom,
  }).map((row) => ({
    ...row,
    score: row.score * (weights.get(row.id) ?? 1),
    composite_score: row.composite_score * (weights.get(row.id) ?? 1),
  })).sort((a, b) => b.score - a.score);

  /* ── Next intent candidates — classifier-safe promoted rows only. */
  const nextIntentCandidates = buildNextIntentCandidates(
    rerankedKnowledge,
    transitionFrom,
  );

  return {
    /* For classifier hints */
    promoted:  rerankedPromoted.slice(0, perKind),
    knowledge:  rerankedKnowledge.slice(0, perKind),

    /* For compose context */
    examples:  rerankedExamples.slice(0, perKind),

    /* Aggregated next-intent probabilities */
    nextIntentCandidates,

    prefix: buildRagPrefix({ scope, prevIntent, currentIntent, nextIntent: null, slots }),

    query: {
      user_text: userText,
      scope,
      prev_intent: prevIntent,
      current_intent: currentIntent,
      transition_from: transitionFrom,
      entry,
      prefix: buildRagPrefix({ scope, prevIntent, currentIntent, nextIntent: null, slots }),
      // embed_text: embedText,
    },
    embed: {
      model: embedded?.model || null,
      dimensions: vector.length,
    },

    metrics: {
      query_ms,
      total: Date.now() - t0,
      broad_rows: broadRows.length,
      chain_rows: chainRows.length,
      promoted_count: rerankedPromoted.length,
      knowledge_count: rerankedKnowledge.length,
      example_count: examples.length,
      transition_from: transitionFrom,
      kind_filters: {
        classifier: ['promoted'],
        composer: ['example'],
        shared: ['knowledge', 'rag', 'faq'],
      },
      min_score: minScore,
      neighbors,
      schema_version: EMBED_SCHEMA_VERSION,
    },
  };
}


// services/aiTraining.js
export async function reembedRow(rowId, { shape = null, row = null } = {}) {
  // Allow caller to pre-load the row (bulk reindex already has it) to skip a SELECT.
  const r = row ?? await one(
    `SELECT id, user_text, response_text, context_text, scope, kind, intent, metadata,
            prev_intent, current_intent, next_intent
       FROM ai_training
      WHERE id=$1 AND deleted_at IS NULL`,
    [rowId]
  );
  if (!r) {
    const err = new Error('not found');
    err.status = 404;
    throw err;
  }

  // ---- metadata coercion ----
  let meta = r.metadata ?? {};
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch { meta = {}; }
  }
  if (meta === null || typeof meta !== 'object') meta = {};

  // ---- shape resolution: explicit shape wins, else infer from metadata ----
  const bodyShape = shape ?? inferShapeFromMetadata(meta);

  // ---- intents (with fallbacks to existing columns) ----
  const metaForShape = {
    ...meta,
    prev_intent:    meta.prev_intent    ?? r.prev_intent    ?? null,
    current_intent: meta.current_intent ?? r.current_intent ?? r.intent ?? null,
    next_intent:    meta.next_intent    ?? r.next_intent    ?? null,
    intent:         meta.intent         ?? r.intent         ?? null,
  };

  let { prev, current, next } = extractIntents(metaForShape, bodyShape, r.intent);
  current = current || r.current_intent || r.intent || null;
  prev    = prev    || r.prev_intent    || null;
  next    = next    || r.next_intent    || current || null;

  // ---- keep metadata in sync ----
  meta.prev_intent    = prev;
  meta.current_intent = current;
  meta.next_intent    = next;

  const modes = {
    prev:    bodyShape?.prev?.mode    ?? meta?.match?.prev?.mode    ?? 'exact',
    current: bodyShape?.current?.mode ?? meta?.match?.current?.mode ?? 'exact',
    next:    bodyShape?.next?.mode    ?? meta?.match?.next?.mode    ?? 'any',
  };
  meta.match = {
    or:      meta?.match?.or ?? true,
    prev:    { mode: modes.prev },
    current: { mode: modes.current },
    next:    { mode: modes.next },
  };

  const transitions = {
    prevKey:    'prev_intent',
    currentKey: 'current_intent',
    nextKey:    'next_intent',
    prev,
    current,
    next,
  };

  // ---- embed text + rag prefix ----
  const embedText = buildEmbedInput({
    kind: r.kind,
    scope: r.scope,
    intent: r.intent,
    user_text: r.user_text,
    context_text: r.context_text,
    response_text: r.response_text,
    metadata: meta,
    shape: bodyShape,
  });

  const ragPrefix = buildRagPrefix({
    scope: r.scope,
    kind: r.kind,
    prevIntent: prev,
    currentIntent: current,
    nextIntent: next,
  });


  console.log(embedText, 'EMBEED')
  // ---- embed + persist ----
  const vec = await embed(embedText);

  await q(
    `UPDATE ai_training
        SET embedding      = $1::vector,
            embed_text     = $2,
            rag_prefix     = $3,
            prev_intent    = $4,
            current_intent = $5,
            next_intent    = $6,
            metadata       = $7::jsonb,
            updated_at     = $8
      WHERE id = $9`,
    [
      `[${vec.vector.join(',')}]`,
      embedText,
      ragPrefix,
      prev,
      current,
      next,
      JSON.stringify(meta),
      now(),
      r.id,
    ]
  );

  return { id: r.id, intents: { prev, current, next }, transitions, match: meta.match };
}

/* ────────────────────────────────────────────────────────── */
/*  Metadata + canonical embed input                           */
/* ────────────────────────────────────────────────────────── */

export function buildMetadata(b) {
  const meta = { ...(b.metadata ?? {}) };
  const { shape, prev, current, next } = normalizeTransitions(b);

  const put = (key, val) => {
    if (val !== undefined && val !== null && val !== '') meta[key] = val;
    else delete meta[key];
  };

  put(shape.prevKey, prev);
  put(shape.currentKey, current || b.intent);
  put(shape.nextKey, next);

  if (b.match) meta.match = normalizeMatch(b.match);
  if (b.confidence) meta.confidence = normalizeConfidence(b.confidence);

  return meta;
}

export function normalizeTransitions(b) {
  let shape;
  if (b.transitions) {
    shape = resolveShape({
      prevKey:    b.transitions.prevKey,
      currentKey: b.transitions.currentKey,
      nextKey:    b.transitions.nextKey,
    });
  } else if (b.shape) {
    shape = resolveShape(b.shape);
  } else {
    shape = DEFAULT_SHAPE;
  }

  const legacyPrev = b.prev_intent ?? b.from_intent ?? null;
  const legacyNext = b.next_intent ?? b.to_intent ?? null;
  const legacyCurr = b.current_intent ?? null;

  const prev = b.transitions?.prev ?? legacyPrev ?? null;
  const current = b.transitions?.current ?? legacyCurr ?? b.intent ?? null;
  const next = b.transitions?.next ?? legacyNext ?? null;

  return { shape, prev, current, next };
}

export function normalizeMatch(input) {
  if (!input) {
    return {
      prev:    { ...DEFAULT_SLOT },
      current: { ...DEFAULT_CURRENT_SLOT },
      next:    { ...DEFAULT_SLOT },
    };
  }

  if (typeof input === 'string' || input.mode) {
    const legacyMode = typeof input === 'string' ? input : input.mode;
    const legacy = typeof input === 'object' ? input : {};
    switch (legacyMode) {
      case 'prev_current':
        return {
          prev:    normalizeSlot({ ...legacy, mode: 'exact' }, DEFAULT_SLOT),
          current: normalizeSlot({ ...legacy, mode: 'exact' }, DEFAULT_CURRENT_SLOT),
          next:    { ...DEFAULT_SLOT },
        };
      case 'prev_only':
        return {
          prev:    normalizeSlot({ ...legacy, mode: 'exact' }, DEFAULT_SLOT),
          current: { ...DEFAULT_SLOT },
          next:    { ...DEFAULT_SLOT },
        };
      case 'current_only':
        return {
          prev:    { ...DEFAULT_SLOT },
          current: normalizeSlot({ ...legacy, mode: 'exact' }, DEFAULT_CURRENT_SLOT),
          next:    { ...DEFAULT_SLOT },
        };
      case 'any':
        return {
          prev:    { ...DEFAULT_SLOT },
          current: normalizeSlot({ ...legacy, mode: 'exact' }, DEFAULT_CURRENT_SLOT),
          next:    { ...DEFAULT_SLOT },
        };
      case 'exact_text':
        return {
          prev:    { ...DEFAULT_SLOT },
          current: { ...DEFAULT_SLOT },
          next:    { ...DEFAULT_SLOT },
          requireText: true,
          textMinScore: 1,
        };
      case 'regex':
        return {
          prev:    { ...DEFAULT_SLOT },
          current: normalizeSlot({ ...legacy, mode: 'regex' }, DEFAULT_CURRENT_SLOT),
          next:    { ...DEFAULT_SLOT },
          requireText: true,
          textMinScore: 0,
        };
      case 'fuzzy':
        return {
          prev:    { ...DEFAULT_SLOT },
          current: { ...DEFAULT_SLOT },
          next:    { ...DEFAULT_SLOT },
          requireText: true,
          textMinScore: legacy.minScore ?? 0.8,
        };
      default:
        return {
          prev:    { ...DEFAULT_SLOT },
          current: { ...DEFAULT_CURRENT_SLOT },
          next:    { ...DEFAULT_SLOT },
        };
    }
  }

  return {
    prev:    normalizeSlot(input.prev, DEFAULT_SLOT),
    current: normalizeSlot(input.current, DEFAULT_CURRENT_SLOT),
    next:    normalizeSlot(input.next, DEFAULT_SLOT),
    ...(typeof input.requireText === 'boolean' ? { requireText: input.requireText } : {}),
    ...(typeof input.textMinScore === 'number' ? { textMinScore: input.textMinScore } : {}),
    ...(input.or === true ? { or: true } : {}),
  };
}


export function normalizeSlot(input, fallback) {
  const base = { ...fallback };
  if (!input) return base;

  const mode = SLOT_MODES.has(input.mode) ? input.mode : base.mode;
  const out = { ...base, mode };

  if (input.value !== undefined) out.value = input.value;
  if (input.pattern !== undefined) out.pattern = input.pattern;
  if (typeof input.caseSensitive === 'boolean') out.caseSensitive = input.caseSensitive;
  if (typeof input.minScore === 'number') out.minScore = input.minScore;

  return out;
}



export function describeMatch(match) {
  const parts = [];
  const slot = (name, s) => {
    if (!s || s.mode === 'none' || s.mode === 'any') return;
    if (s.mode === 'exact') parts.push(`${name}=exact`);
    else if (s.mode === 'regex') parts.push(`${name}=regex`);
    else if (s.mode === 'fuzzy') parts.push(`${name}=fuzzy`);
  };
  slot('prev', match.prev);
  slot('current', match.current);
  slot('next', match.next);
  if (match.requireText) parts.push(`text>=${match.textMinScore ?? 0.8}`);
  return parts.length ? parts.join(' & ') : 'any';
}


export function resolveShape(input) {
  if (!input) return DEFAULT_SHAPE;
  if (typeof input === 'string') return SHAPE_PRESETS[input] ?? DEFAULT_SHAPE;
  if (typeof input === 'object') {
    return {
      prevKey:    input.prevKey    || DEFAULT_SHAPE.prevKey,
      currentKey: input.currentKey || DEFAULT_SHAPE.currentKey,
      nextKey:    input.nextKey    || DEFAULT_SHAPE.nextKey,
    };
  }
  return DEFAULT_SHAPE;
}



export function extractIntents(meta, shape, fallbackIntent) {
  return {
    prev:    meta[shape.prevKey]    ?? meta.prev_intent    ?? null,
    current: meta[shape.currentKey] ?? meta.current_intent ?? fallbackIntent ?? null,
    next:    meta[shape.nextKey]    ?? meta.next_intent    ?? null,
  };
}



/* ────────────────────────────────────────────────────────── */
/*  Shape + rerank helpers                                     */
/* ────────────────────────────────────────────────────────── */
/**
 * Which context list a row belongs to. Typed memory (m007) decides by memory_type:
 * phrasings help the classifier, knowledge is facts, examples are style. Older rows
 * fall back to their kind (knowledge, rag and faq are all knowledge).
 */
export function memoryBucket(r) {
  if (r.memory_type === 'phrasing') return 'promoted';
  if (r.memory_type === 'knowledge') return 'knowledge';
  if (r.memory_type === 'example') return r.kind === RAG_KINDS.PROMOTED ? 'promoted' : 'example';
  if (r.kind === RAG_KINDS.PROMOTED) return 'promoted';
  if (KNOWLEDGE_KINDS.has(r.kind)) return 'knowledge';
  if (r.kind === RAG_KINDS.EXAMPLE) return 'example';
  return null;
}

function memoryBucketType(r) {
  const b = memoryBucket(r);
  return b === 'promoted' ? 'phrasing' : b;
}

/** A fact outside its valid_from..valid_until window is not served. */
export function knowledgeIsCurrent(r, at = Date.now()) {
  const c = r.content && typeof r.content === 'object' ? r.content : {};
  const from = Number(c.valid_from ?? r.metadata?.valid_from);
  const until = Number(c.valid_until ?? r.metadata?.valid_until);
  if (Number.isFinite(from) && from > 0 && at < from) return false;
  if (Number.isFinite(until) && until > 0 && at > until) return false;
  return true;
}

function shapeRow(r, transitionFrom) {
  const chainMatch =
    !!transitionFrom && r.prev_intent === transitionFrom;
  return {
    id: r.id,
    intent: r.intent,
    scope: r.scope,
    kind: r.kind,
    memory_type: r.memory_type || memoryBucketType(r),
    content: r.content && typeof r.content === 'object' ? r.content : null,
    dialect: r.dialect,
    prev_intent: r.prev_intent,
    current_intent: r.current_intent,
    next_intent: r.next_intent,
    user_text: r.user_text,
    response_text: r.response_text,
    context_text: r.context_text,
    embed_text: r.embed_text,
    rag_prefix: r.rag_prefix || buildRagPrefix({
      scope: r.scope,
      prevIntent: r.prev_intent,
      currentIntent: r.current_intent,
      nextIntent: r.next_intent,
      kind: r.kind,
    }),
    text: r.context_text || r.user_text,
    quality: r.quality,
    source: r.source,
    metadata: parseMetadata(r.metadata),
    score: r6(r.score),
    chain_match: chainMatch,
  };
}

/**
 * Retrieval weight per memory row from the ratings of the replies it shaped (last 90 days):
 * examples, phrasings (promoted rows) and facts (knowledge) alike, 0.8 to 1.2.
 */
export async function memoryFeedbackWeights(ids) {
  if (!ids.length) return new Map();
  const rows = await q(
    `SELECT candidate.id, count(*) FILTER (WHERE f.feedback = 'up')::int AS good,
            count(*) FILTER (WHERE f.feedback IN ('down', 'correction'))::int AS bad
       FROM ai_message_feedback f
       JOIN ai_messages m ON m.id = f.message_id AND m.tenant_id = f.tenant_id
       JOIN unnest($1::text[]) candidate(id)
         ON ${turnSql.usedMemory('candidate.id')}
      WHERE m.deleted_at IS NULL AND f.updated_at >= $2
      GROUP BY candidate.id`,
    [[...new Set(ids)], Date.now() - 90 * 86_400_000],
  );
  return new Map(rows.map(({ id, good, bad }) => [id, feedbackWeight(good, bad)]));
}
export const exampleFeedbackWeights = memoryFeedbackWeights;

export function rankContextRows(rows, transitionFrom, weights = new Map()) {
  return [...rows]
    .map((row) => {
      const vectorScore = Number(row.score) || 0;
      const quality = Math.max(0, Math.min(1, Number(row.quality ?? 1)));
      const chainMatch = Boolean(row.chain_match);
      // Keep similarity dominant. Quality, ratings and transition matching are small,
      // deterministic tie-breakers, not substitutes for semantic relevance; thresholds
      // read vector_score, so a well-rated row is ranked higher but never let through.
      const composite = Math.min(
        1,
        vectorScore * (0.85 + quality * 0.15) * (chainMatch ? 1.12 : 1) * (weights.get(row.id) ?? 1),
      );
      return {
        ...row,
        vector_score: r6(vectorScore),
        structural: chainMatch ? 1 : 0,
        composite_score: r6(composite),
        score: r6(composite),
      };
    })
    .sort((a, b) => Number(b.score || 0) - Number(a.score || 0));
}

function buildNextIntentCandidates(rows, transitionFrom) {
  if (!rows.length) return [];
  const byIntent = new Map();
  const BOOST = 1.35;
  for (const r of rows) {
    if (!r.intent || r.intent === 'unknown') continue;
    const chainMatch = transitionFrom && r.prev_intent === transitionFrom;
    const weighted = Number(r.score) * (chainMatch ? BOOST : 1);
    const entry = byIntent.get(r.intent) || {
      intent: r.intent, score: 0, count: 0, chain_match: false, examples: [],
    };
    entry.score += weighted;
    entry.count += 1;
    entry.chain_match = entry.chain_match || !!chainMatch;
    if (entry.examples.length < 3) entry.examples.push(r.id);
    byIntent.set(r.intent, entry);
  }
  return [...byIntent.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map((c) => ({ ...c, score: r6(c.score) }));
}

export function diversifyByIntent(list, { perIntentCap = 2, limit = 6 } = {}) {
  const out = [];
  const counts = new Map();
  for (const c of list) {
    const key = c.intent || 'unknown';
    const n = counts.get(key) || 0;
    if (n >= perIntentCap) continue;
    out.push(c);
    counts.set(key, n + 1);
    if (out.length >= limit) break;
  }
  return out;
}

/* ────────────────────────────────────────────────────────── */
/*  upsertTraining — unchanged contract, canonical embed text   */
/* ────────────────────────────────────────────────────────── */
export async function upsertTraining({
  id, intent, scope = 'general', kind = 'example', dialect = 'any',
  userText, responseText = null, contextText = null,
  prevIntent = null, currentIntent = null, slots = null,
  source = 'manual', quality = 1, nextIntent = null, metadata = {},
}) {
  const curr = intent || currentIntent || 'unknown';
  const embedText = buildRagDocument({
    scope, prevIntent, currentIntent: curr, nextIntent, slots,
    userText, contextText, responseText, kind,
  });
  const { vector } = await embedVector(embedText, config.embedModel);
  const vectorLiteral = `[${vector.join(',')}]`;
  const now = Date.now();
  const rowId = id || `trn_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  await q(
    `INSERT INTO ai_training
       (id, intent, scope, kind, dialect, user_text, response_text, context_text,
        embedding, embed_text, rag_prefix, prev_intent, current_intent, next_intent,
        source, quality, is_active, metadata, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::vector,$10,$11,$12,$13,$14,$15,$16,TRUE,$17::jsonb,$18,$18)
     ON CONFLICT (id) DO UPDATE SET
       intent=EXCLUDED.intent, scope=EXCLUDED.scope, kind=EXCLUDED.kind,
       dialect=EXCLUDED.dialect, user_text=EXCLUDED.user_text,
       response_text=EXCLUDED.response_text, context_text=EXCLUDED.context_text,
       embedding=EXCLUDED.embedding, embed_text=EXCLUDED.embed_text,
       rag_prefix=EXCLUDED.rag_prefix, prev_intent=EXCLUDED.prev_intent,
       current_intent=EXCLUDED.current_intent, next_intent=EXCLUDED.next_intent,
       source=EXCLUDED.source, quality=EXCLUDED.quality,
       metadata=EXCLUDED.metadata, updated_at=EXCLUDED.updated_at`,
    [rowId, curr, scope, kind, dialect, userText, responseText,
     contextText || null, vectorLiteral, embedText,
     buildRagPrefix({ scope, prevIntent, currentIntent: curr, nextIntent, slots, kind }),
     prevIntent, curr, nextIntent, source, quality,
     JSON.stringify({ ...metadata, rag_schema: EMBED_SCHEMA_VERSION, content_role: kind }), now],
  );
  return rowId;
}




/* ────────────────────────────────────────────────────────── */
/*  Internal                                                    */
/* ────────────────────────────────────────────────────────── */
function norm(v) {
  if (v === null || v === undefined || v === '') return SENTINEL;
  return String(v).trim().replace(/\s+/g, ' ').replace(/[|\n\r]/g, ' ');
}
function normSlots(slots) {
  if (!slots || typeof slots !== 'object') return SENTINEL;
  const keys = Object.keys(slots).filter((k) => slots[k] != null).sort();
  if (!keys.length) return SENTINEL;
  return keys.map((k) => `${k}=${norm(slots[k])}`).join(';').slice(0, SLOT_BLOCK_MAX_CHARS);
}




function r6(n) {
  const num = Number(n);
  return Number.isFinite(num) ? Number(num.toFixed(6)) : null;
}
function pickSearchWeight(kind) {
  if (kind === 'feedback') return SEARCH_FEEDBACK_W;
  if (kind === 'promoted') return SEARCH_PROMOTED_W;
  return 1.0;
}



const CHAIN_FETCH_MULT    = 3;
const CHAIN_BOOST         = 1.35;
const MIN_SCORE_FLOOR     = 0.05;
const NEXT_INTENT_LIMIT   = 5;
const FEEDBACK_WEIGHT     = 1.15;
const PROMOTED_WEIGHT     = 1.10;

// ---------------------------------------------------------------
// Canonical document builders
// ---------------------------------------------------------------

export function buildRagDocument({
  scope, kind, prevIntent, currentIntent, nextIntent,
  slots, intent, userText, contextText, responseText,
}) {
  const lines = [];
  // lines.push(`scope:${scope || 'general'} · kind:${kind || 'unknown'}`);
  // if (prevIntent || currentIntent || nextIntent) {
  //   lines.push(
  //     `Transition: prev:${prevIntent ?? '-'} → ` +
  //     `curr:${currentIntent ?? '-'} → ` +
  //     `next:${nextIntent ?? '-'}`,
  //   );
  // }
  // if (slots && typeof slots === 'object' && Object.keys(slots).length) {
  //   lines.push(`Slots: ${JSON.stringify(slots)}`);
  // }
  lines.push(`Customer: ${userText || ''}`);
  if (responseText) lines.push(`Assistant: ${responseText}`);
  if (contextText) lines.push(`Context: ${contextText}`);
  return lines.join('\n');
}

export function buildRagPrefix({ scope, kind, prevIntent, currentIntent, nextIntent }) {
  return [
    'v=rag.v6',
    `scope=${scope || 'general'}`,
    kind ? `kind=${kind}` : null,
    (prevIntent || currentIntent || nextIntent)
      ? `prev=${prevIntent ?? '-'} · curr=${currentIntent ?? '-'} · next=${nextIntent ?? '-'}`
      : null,
  ].filter(Boolean).join(' · ');
}

export function buildIntentDocument(it) {
  const next = it.next_intents ?? [];
  const nextLabels = next.length ? next.join(' | ') : '(terminal or none)';
  const slots = Array.isArray(it.slot_schema) && it.slot_schema.length
    ? it.slot_schema.map(s => `${s.name}:${s.type}${s.required ? '*' : ''}`).join(', ')
    : '(none)';
  return [
    `Intent: ${it.name}`,
    `Scope: ${it.scope}`,
    `Flow: ${it.flow_mode}${it.is_terminal ? ' · terminal' : ''}`,
    `Priority: ${it.priority} · Confidence threshold: ${it.confidence_threshold}`,
    `Description: ${it.description}`,
    `Allowed next intents: ${nextLabels}`,
    `Required slots: ${slots}`,
    it.system_prompt ? `Behavioral contract: ${it.system_prompt}` : '',
    it.response_template ? `Response shape: ${it.response_template}` : '',
  ].filter(Boolean).join('\n');
}

export function buildIntentPrefix(it) {
  const next = it.next_intents ?? [];
  return `IntentRegistry: ${it.name} · scope=${it.scope} · mode=${it.flow_mode}` +
    (it.is_terminal ? ' · terminal' : '') +
    (next.length ? ` · allowed_next=${next.join('|')}` : '');
}

export function buildEmbedInput({
  kind,
  scope,
  intent,
  user_text,
  context_text,
  response_text,
  metadata = {},
  shape,
}) {
  const s = shape || inferShapeFromMetadata(metadata);

  const prev    = metadata[s.prevKey]    ?? metadata.prev_intent    ?? null;
  const current = metadata[s.currentKey] ?? metadata.current_intent ?? intent ?? null;
  const next    = metadata[s.nextKey]    ?? metadata.next_intent    ?? null;

  const slots =
    metadata.slots && typeof metadata.slots === 'object' ? metadata.slots : null;



  return buildRagDocument({
    scope,
    kind,
    prevIntent: prev,
    currentIntent: current,
    nextIntent: next,
    slots,
    intent,
    userText: user_text || '',
    contextText: context_text || null,
    responseText: response_text,
  });
}

export function inferShapeFromMetadata(meta) {
  if (!meta || typeof meta !== 'object') return DEFAULT_SHAPE;
  const presets = [
    DEFAULT_SHAPE,
    SHAPE_PRESETS.from_to,
    SHAPE_PRESETS.source_target,
    SHAPE_PRESETS.before_after,
    SHAPE_PRESETS.entry_exit,
  ];
  for (const preset of presets) {
    if (
      Object.prototype.hasOwnProperty.call(meta, preset.prevKey) ||
      Object.prototype.hasOwnProperty.call(meta, preset.nextKey) ||
      Object.prototype.hasOwnProperty.call(meta, preset.currentKey)
    ) return preset;
  }
  return DEFAULT_SHAPE;
}


// ---------------------------------------------------------------
// Reranking
// ---------------------------------------------------------------

function pickWeight(kind) {
  if (kind === 'feedback') return FEEDBACK_WEIGHT;
  if (kind === 'promoted') return PROMOTED_WEIGHT;
  return 1.0;
}

export function rerankByIntentChain(
  rows,
  { prevIntent, currentIntent, nextIntent } = {},
) {
  const transition = currentIntent || prevIntent || null;
  return rows
    .map((r) => {
      const similarity = Number(r.similarity ?? r.score ?? 0);
      const chainMatch  = !!(transition && r.prev_intent === transition);
      const sameCurrent = !!(currentIntent && (r.current_intent === currentIntent || r.intent === currentIntent));
      const nextMatch   = !!(nextIntent && (r.next_intent === nextIntent || r.intent === nextIntent));
      const boost =
        pickWeight(r.kind) *
        (chainMatch ? CHAIN_BOOST : 1.0) *
        (sameCurrent ? 1.10 : 1.0) *
        (nextMatch ? 1.15 : 1.0);
      const composite = similarity * boost;
      return {
        ...r,
        score: composite,
        vector_score: similarity,
        composite_score: composite,
        structural: chainMatch ? CHAIN_BOOST : 0,
        chain_match: chainMatch,
        match_kind: chainMatch ? 'chain' : 'vector',
      };
    })
    .sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------
// Raw vector search
// ---------------------------------------------------------------

async function vectorSearch({
  vectorLiteral, scope, kind, includeGeneral, prevIntent = null, limit,
}) {
  const raw = await q(
    `SELECT id, intent, scope, kind, dialect,
            user_text, response_text, context_text,
            prev_intent, current_intent, next_intent,
            embed_text, rag_prefix, source, quality, metadata,
            (embedding IS NOT NULL) AS has_embedding,
            1 - (embedding <=> $1::vector) AS score
       FROM ai_training
      WHERE deleted_at IS NULL
        AND is_active = TRUE
        AND embedding IS NOT NULL
        AND metadata->>'awaiting_check' IS NULL
        AND ($2::text IS NULL OR scope = $2 OR ($4::boolean AND scope = 'general'))
        AND ($3::text IS NULL OR kind = $3)
        AND ($5::text IS NULL OR prev_intent = $5)
      ORDER BY embedding <=> $1::vector
      LIMIT $6`,
    [vectorLiteral, scope, kind, includeGeneral, prevIntent, limit],
  );
  const rows = raw?.rows || raw || [];
  return rows.filter((r) => Number(r.score) >= MIN_SCORE_FLOOR);
}

// ---------------------------------------------------------------
// Next-intent resolver
//   combines registry (declared) + ai_intent_edges (observed) + hits
// ---------------------------------------------------------------

export async function resolveNextIntents({ fromIntent, hits, k = NEXT_INTENT_LIMIT }) {
  const from = fromIntent || null;

  const srcRow = from
    ? await one(
        `SELECT name, next_intents, priority, confidence_threshold, is_terminal, scope, flow_mode
           FROM ai_intents WHERE name=$1 AND deleted_at IS NULL ORDER BY (status = 'active') DESC LIMIT 1`,
        [from],
      )
    : null;
  const declared = new Set(srcRow?.next_intents ?? []);

  const edgesRaw = from
    ? await q(
        `SELECT to_intent, count, weight
           FROM ai_intent_edges
          WHERE from_intent=$1 AND kind IN ('observed','confirmed')
          ORDER BY count DESC LIMIT 32`,
        [from],
      )
    : { rows: [] };
  const observed = new Map(
    (edgesRaw.rows || edgesRaw).map(e => [e.to_intent, Number(e.count)]),
  );

  const byIntent = new Map();
  const sims = (hits || [])
    .map(h => Number(h.score || h.vector_score || 0))
    .filter(Number.isFinite);
  const median = sims.length
    ? [...sims].sort((a, b) => a - b)[Math.floor(sims.length / 2)]
    : 0.4;

  for (const h of hits || []) {
    if (!h.intent || h.intent === 'unknown') continue;
    const entry = byIntent.get(h.intent) || {
      intent: h.intent, score: 0, count: 0, chain_match: false, examples: [],
    };
    entry.score += Number(h.score || h.vector_score || 0);
    entry.count += 1;
    entry.chain_match = entry.chain_match || (from && h.prev_intent === from);
    if (entry.examples.length < 3) entry.examples.push(h.id);
    byIntent.set(h.intent, entry);
  }

  for (const name of declared) {
    if (!byIntent.has(name)) {
      byIntent.set(name, {
        intent: name, score: median * 0.6, count: 0, chain_match: false, examples: [],
      });
    }
  }

  const names = [...byIntent.keys()];
  const metaRows = names.length
    ? await q(
        `SELECT name, priority, confidence_threshold, scope, is_terminal, flow_mode
           FROM ai_intents WHERE name = ANY($1::text[])`,
        [names],
      )
    : { rows: [] };
  const metaMap = new Map((metaRows.rows || metaRows).map(m => [m.name, m]));

  const scored = [];
  for (const entry of byIntent.values()) {
    const m = metaMap.get(entry.intent);
    const isDeclared    = declared.has(entry.intent);
    const observedCount = observed.get(entry.intent) || 0;
    const priority      = Number(m?.priority ?? 50);
    const threshold     = Number(m?.confidence_threshold ?? 0.5);

    const boost =
      (isDeclared ? 1.5 : 1.0) *
      (1 + Math.min(1, observedCount / 5)) *
      (entry.chain_match ? 1.35 : 1.0) *
      (1 + priority / 500);

    const rawConfidence = Math.min(1, entry.score / Math.max(1e-6, median * 3));
    const accepted      = rawConfidence >= threshold;

    scored.push({
      intent: entry.intent,
      score: round6(entry.score * boost),
      raw_confidence: round6(rawConfidence),
      confidence_threshold: threshold,
      priority,
      scope: m?.scope ?? null,
      flow_mode: m?.flow_mode ?? null,
      is_terminal: !!m?.is_terminal,
      declared: isDeclared,
      observed_count: observedCount,
      chain_match: entry.chain_match,
      hit_count: entry.count,
      accepted,
      reasons: [
        isDeclared ? 'declared next_intent' : 'not declared',
        observedCount ? `observed ${observedCount}×` : 'unobserved',
        entry.chain_match ? 'chain match' : null,
        priority >= 75 ? `priority ${priority}` : null,
      ].filter(Boolean),
      examples: entry.examples,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, k);
}

// ---------------------------------------------------------------
// Public search entry
// ---------------------------------------------------------------

export async function searchRag({
  userText, scope, kind, k = 8, prevIntent, currentIntent, slots, includeGeneral = true,
}) {
  const t0 = Date.now();
  const transition_from = currentIntent || prevIntent || null;

  const queryPrefix = buildRagPrefix({
    scope: scope || 'general', kind,
    prevIntent: transition_from, currentIntent: null, nextIntent: null,
  });
  const embedText = buildRagDocument({
    scope: scope || 'general', kind,
    prevIntent: transition_from, currentIntent: null, nextIntent: null,
    slots, userText,
  });

  const tEmbed = Date.now();
  const vec = await embed(embedText);
  const embed_ms = Date.now() - tEmbed;
  const vectorLiteral = `[${vec.vector.join(',')}]`;

  const fetchLimit = Math.max(k * CHAIN_FETCH_MULT, k);

  const tBroad = Date.now();
  const broadRows = await vectorSearch({
    vectorLiteral, scope, kind, includeGeneral, limit: fetchLimit,
  });
  const broad_ms = Date.now() - tBroad;

  let chainRows = [];
  let chain_ms = 0;
  if (transition_from) {
    const tChain = Date.now();
    chainRows = await vectorSearch({
      vectorLiteral, scope, kind, includeGeneral,
      prevIntent: transition_from, limit: fetchLimit,
    });
    chain_ms = Date.now() - tChain;
  }

  const byId = new Map();
  const tag = (r, via) => {
    if (!r?.id) return;
    const existing = byId.get(r.id);
    if (!existing) {
      byId.set(r.id, {
        ...r, score: Number(r.score), weight: pickWeight(r.kind),
        _via: new Set([via]),
      });
      return;
    }
    if (Number(r.score) > existing.score) existing.score = Number(r.score);
    existing._via.add(via);
  };
  for (const r of broadRows) tag(r, 'vector');
  for (const r of chainRows) tag(r, 'chain');

  const merged = [...byId.values()].map((r) => {
    const chain_match = !!(transition_from && r.prev_intent === transition_from);
    const match_kind =
      r._via.has('vector') && r._via.has('chain') ? 'both'
        : r._via.has('chain') ? 'chain'
          : 'vector';
    const { _via, ...rest } = r;
    return { ...rest, vector_score: r.score, chain_match, match_kind };
  });

  const tRerank = Date.now();
  const reranked = rerankByIntentChain(merged, { currentIntent: transition_from });
  const rerank_ms = Date.now() - tRerank;

  const hits = reranked.slice(0, k).map(shapeHit);

  const next_intent_candidates = await resolveNextIntents({
    fromIntent: transition_from,
    hits,
    k: NEXT_INTENT_LIMIT,
  });

  const total_ms = Date.now() - t0;

  return {
    ok: true,
    query: {
      user_text: userText,
      scope: scope || null,
      kind: kind || null,
      k,
      prev_intent: prevIntent || null,
      current_intent: currentIntent || null,
      transition_from,
      slots: slots || null,
      include_general: includeGeneral,
      prefix: queryPrefix,
      embed_text: embedText,
    },
    embed: {
      model: vec.model || null,
      dimensions: vec.vector?.length || null,
      latency_ms: embed_ms,
      vector_preview: (vec.vector || []).slice(0, 8).map(round6),
    },
    meta: {
      total_ms,
      embed_ms,
      broad_ms,
      chain_ms,
      rerank_ms,
      fetch_limit: fetchLimit,
      candidates_broad: broadRows.length,
      candidates_chain: chainRows.length,
      candidates_merged: merged.length,
      hits_returned: hits.length,
      ranking: 'composite',
      chain_matched_hits: hits.filter(h => h.chain_match).length,
    },
    next_intent_candidates,
    count: hits.length,
    embed_model: vec.model || null,
    hits,
    rows: hits,
  };
}

function shapeHit(h) {
  const similarity = Number(h.similarity ?? h.vector_score ?? h.score ?? 0);
  const composite  = Number(h.score ?? similarity);
  return {
    id: h.id,
    intent: h.intent,
    scope: h.scope,
    kind: h.kind,
    dialect: h.dialect,
    user_text: h.user_text,
    response_text: h.response_text,
    context_text: h.context_text,
    prev_intent: h.prev_intent,
    current_intent: h.current_intent,
    next_intent: h.next_intent,
    quality: h.quality,
    source: h.source,
    metadata: parseMetadata(h.metadata),
    embed_text: h.embed_text,
    rag_prefix: h.rag_prefix,
    score: round6(similarity),
    vector_score: round6(h.vector_score ?? similarity),
    composite_score: round6(composite),
    structural: round6(h.structural ?? 0),
    chain_match: !!h.chain_match,
    match_kind: h.match_kind || 'vector',
  };
}

function round6(n) {
  const num = Number(n);
  return Number.isFinite(num) ? Number(num.toFixed(6)) : null;
}

function parseMetadata(m) {
  if (!m) return {};
  if (typeof m === 'string') {
    try { return JSON.parse(m); } catch { return {}; }
  }
  return m;
}
