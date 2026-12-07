import { Router } from 'express';
import { q, one } from '../db.js';
import { embed } from '../ollama.js';
import {
  buildRagDocument,
  buildRagPrefix,
  rerankByIntentChain,
  EMBED_SCHEMA_VERSION,
} from '../langchain/retrieve.js';

export const ragRouter = Router();

const MAX_K            = 50;
const DEFAULT_K        = 8;
const CHAIN_FETCH_MULT = 3;
const CHAIN_BOOST      = 1.35;
const MIN_SCORE_FLOOR  = 0.05;
const NEXT_INTENT_LIMIT = 5;

/* ─────────────────────────────────────────────────────────
 * POST /rag/search
 * ───────────────────────────────────────────────────────── */
ragRouter.post('/rag/search', async (req, res, next) => {
  try {
    const body = req.body || {};
    const userText = String(body.user_text || '').trim();
    if (!userText) return res.status(400).json({ ok: false, error: 'user_text required' });
    const out = await searchRagImpl({
      userText,
      scope: body.scope || null,
      kind: body.kind || null,
      k: clampInt(body.k, 1, MAX_K, DEFAULT_K),
      prevIntent: body.prev_intent || null,
      currentIntent: body.current_intent || null,
      slots: body.slots && typeof body.slots === 'object' ? body.slots : null,
      // includeGeneral: body.include_general !== false,
    });
    res.json(out);
  } catch (e) { next(e); }
});

/* ─────────────────────────────────────────────────────────
 * GET /rag/intents
 * Returns the intent graph + observed edges from session logs.
 * ───────────────────────────────────────────────────────── */
ragRouter.get('/rag/intents', async (req, res, next) => {
  try {
    const scope = normFilter(req.query.scope);
    const rows = await q(
      `SELECT name, scope, description, priority, confidence_threshold,
              flow_mode, is_terminal, next_intents, metadata
         FROM ai_intents
        WHERE is_active
          AND ($1::text IS NULL OR scope = $1 OR scope = 'general')
        ORDER BY priority DESC, name ASC`,
      [scope],
    );
    const observed = await q(
      `SELECT from_intent, to_intent, COUNT(*)::int AS count
         FROM session_events
        WHERE from_intent IS NOT NULL AND to_intent IS NOT NULL
        GROUP BY 1, 2
        ORDER BY count DESC
        LIMIT 500`,
    );
    const observedMap = new Map();
    for (const r of observed) {
      if (!observedMap.has(r.from_intent)) observedMap.set(r.from_intent, []);
      observedMap.get(r.from_intent).push({ to: r.to_intent, count: r.count });
    }
    const intents = rows.map((r) => ({
      name: r.name,
      scope: r.scope,
      description: r.description,
      priority: r.priority,
      confidence_threshold: Number(r.confidence_threshold),
      flow_mode: r.flow_mode,
      is_terminal: r.is_terminal,
      slot_schema: r.metadata?.slot_schema || [],
      declared_edges: (Array.isArray(r.next_intents) ? r.next_intents : [])
        .map((to) => ({ to, count: null })),
      observed_edges: observedMap.get(r.name) || [],
    }));
    res.json({ intents });
  } catch (e) { next(e); }
});

/* ─────────────────────────────────────────────────────────
 * POST /rag/next-intent
 * Explicit next-intent scorer (used by the retrieval lab).
 * ───────────────────────────────────────────────────────── */
ragRouter.post('/rag/next-intent', async (req, res, next) => {
  try {
    const body = req.body || {};
    const userText = String(body.user_text || '').trim();
    if (!userText) return res.status(400).json({ ok: false, error: 'user_text required' });
    const out = await searchRagImpl({
      userText,
      scope: body.scope || null,
      kind: null,
      k: clampInt(body.k, 1, MAX_K, 6),
      prevIntent: body.prev_intent || null,
      currentIntent: body.current_intent || null,
      slots: null,
      includeGeneral: true,
    });
    res.json({ candidates: out.next_intent_candidates, meta: out.meta });
  } catch (e) { next(e); }
});

/* ─────────────────────────────────────────────────────────
 * POST /rag/confirm-transition
 * Persist an observed transition — this is the "training
 * signal" that updates the observed-edge graph.
 * ───────────────────────────────────────────────────────── */
ragRouter.post('/rag/confirm-transition', async (req, res, next) => {
  try {
    const b = req.body || {};
    if (!b.next_intent) return res.status(400).json({ error: 'next_intent required' });
    await q(
      `INSERT INTO session_events (session_id, from_intent, to_intent, user_text, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        b.session_id || 'lab',
        b.current_intent || b.prev_intent || null,
        b.next_intent,
        b.user_text || null,
        Date.now(),
      ],
    );
    res.status(201).json({ ok: true });
  } catch (e) { next(e); }
});

/* ─────────────────────────────────────────────────────────
 * GET /rag/reindex/stream (SSE)
 * Rebuilds embed_text + rag_prefix + vector for every row.
 * ───────────────────────────────────────────────────────── */
ragRouter.get('/rag/reindex/stream', async (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const send = (event, payload) => {
    try { res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`); } catch { /* gone */ }
  };
  const heartbeat = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* gone */ } }, 15_000);
  let aborted = false;
  req.on('close', () => { aborted = true; clearInterval(heartbeat); });

  try {
    const rows = await q(
      `SELECT id, user_text, response_text, context_text, kind, intent, scope,
              prev_intent, current_intent, next_intent, metadata
         FROM ai_training
        WHERE deleted_at IS NULL AND is_active = TRUE
        ORDER BY updated_at ASC`,
    );
    let done = 0, failed = 0;
    send('start', { total: rows.length, embed_schema_version: EMBED_SCHEMA_VERSION });
    send('progress', { total: rows.length, done, failed, finished: false });

    const CONCURRENCY = 4;
    for (let i = 0; i < rows.length; i += CONCURRENCY) {
      if (aborted) break;
      await Promise.all(rows.slice(i, i + CONCURRENCY).map(async (r) => {
        try {
          const meta = parseMeta(r.metadata);
          const prev = r.prev_intent ?? meta.prev_intent ?? null;
          const current = r.current_intent ?? r.intent ?? meta.current_intent ?? null;
          const next = r.next_intent ?? meta.next_intent ?? null;
          const includeResponse = ['example', 'promoted', 'faq'].includes(r.kind);
          const embedText = buildRagDocument({
            scope: r.scope, kind: r.kind,
            prevIntent: prev, currentIntent: current, nextIntent: next,
            slots: meta.slots || null, intent: r.intent,
            userText: r.user_text, contextText: r.context_text,
            responseText: includeResponse ? r.response_text : null,
          });
          const prefix = buildRagPrefix({
            scope: r.scope, kind: r.kind,
            prevIntent: prev, currentIntent: current, nextIntent: next,
            slots: meta.slots || null,
          });
          const vec = await embed(embedText);
          await q(
            `UPDATE ai_training
                SET embedding=$1::vector, embed_text=$2, rag_prefix=$3, updated_at=$4
              WHERE id=$5`,
            [`[${vec.vector.join(',')}]`, embedText, prefix, Date.now(), r.id],
          );
          done++;
        } catch (err) {
          failed++;
          console.error('[reindex]', r.id, err.message);
        }
        send('progress', { total: rows.length, done, failed, finished: false });
      }));
    }
    send('done', { total: rows.length, done, failed, finished: aborted ? 'aborted' : true });
    clearInterval(heartbeat);
    res.end();
  } catch (e) {
    clearInterval(heartbeat);
    send('error', { error: e.message });
    res.end();
  }
});

/* ─────────────────────────────────────────────────────────
 * Shared implementation
 * ───────────────────────────────────────────────────────── */
export async function searchRagImpl({
  userText,
  scope,
  kind,
  k = DEFAULT_K,
  prevIntent = null,
  currentIntent = null,
  slots = null,
  includeGeneral = true,
}) {
  const t0 = Date.now();
  const transitionFrom = currentIntent || prevIntent || null;
  console.log(scope, kind, userText, 'SCOPPE')
  const queryPrefix = buildRagPrefix({
    scope: scope || 'general',
    kind,
    prevIntent: prevIntent,
    currentIntent: transitionFrom,
    nextIntent: null,
    slots,
  });
  const embedText = buildRagDocument({
    scope: scope || 'general',
    kind,
    prevIntent: prevIntent,
    currentIntent: transitionFrom,
    slots,
    userText,
  });

  const tEmbed = Date.now();
  const vec = await embed(embedText);
  const embed_ms = Date.now() - tEmbed;
  const vectorLiteral = `[${vec.vector.join(',')}]`;
  const fetchLimit = Math.max(k * CHAIN_FETCH_MULT, k);

  const broadRows = await vectorSearch({
    vectorLiteral, scope, kind,  limit: fetchLimit,
  });

  
  let chainRows = [];
  if (transitionFrom) {
    chainRows = await vectorSearch({
      vectorLiteral, scope, kind, 
      prevIntent: transitionFrom, limit: fetchLimit,
    });
  }

  const merged = mergeHits(broadRows, chainRows, transitionFrom);
  const reranked = rerankByIntentChain(merged, {
    prevIntent: transitionFrom,
    currentIntent,
  });
  const hits = reranked.slice(0, k).map((h) => shapeHit(h));
  const nextIntentCandidates = buildNextIntentCandidates(merged, transitionFrom);

  return {
    ok: true,
    query: {
      user_text: userText,
      scope: scope || null,
      kind: kind || null,
      k,
      prev_intent: prevIntent,
      current_intent: currentIntent,
      transition_from: transitionFrom,
      slots,
      include_general: includeGeneral,
      prefix: queryPrefix,
      embed_text: embedText,
    },
    embed: {
      model: vec.model,
      dimensions: vec.vector.length,
      latency_ms: embed_ms,
    },
    meta: {
      total_ms: Date.now() - t0,
      candidates_broad: broadRows.length,
      candidates_chain: chainRows.length,
      candidates_merged: merged.length,
      chain_matched_hits: hits.filter((h) => h.chain_match).length,
    },
    next_intent_candidates: nextIntentCandidates,
    count: hits.length,
    embed_model: vec.model,
    hits,
    rows: hits,
  };
}

async function vectorSearch({
  vectorLiteral, scope, kind,  prevIntent = null, limit,
}) {
  const rows = await q(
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
        AND ($2::text IS NULL OR scope = $2)
        AND ($3::text IS NULL OR kind = $3)
        AND ($4::text IS NULL OR prev_intent = $4)
      ORDER BY embedding <=> $1::vector
      LIMIT $5`,
    [vectorLiteral, scope, kind, prevIntent, limit],
  );
  return rows.filter((r) => Number(r.score) >= MIN_SCORE_FLOOR);
}

function mergeHits(broadRows, chainRows, transitionFrom) {
  const byId = new Map();
  const tag = (r, via) => {
    if (!r?.id) return;
    const ex = byId.get(r.id);
    if (!ex) {
      byId.set(r.id, { ...r, score: Number(r.score), _via: new Set([via]) });
      return;
    }
    if (Number(r.score) > ex.score) ex.score = Number(r.score);
    ex._via.add(via);
  };
  broadRows.forEach((r) => tag(r, 'vector'));
  chainRows.forEach((r) => tag(r, 'chain'));

  return [...byId.values()].map((r) => {
    const chain_match = transitionFrom && r.prev_intent === transitionFrom;
    const match_kind =
      r._via.has('vector') && r._via.has('chain') ? 'both'
      : r._via.has('chain') ? 'chain'
      : 'vector';
    const { _via, ...rest } = r;
    return { ...rest, vector_score: r.score, chain_match, match_kind };
  });
}

function shapeHit(h) {
  const similarity = Number(h.similarity ?? h.vector_score ?? h.score ?? 0);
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
    quality: Number(h.quality ?? 1),
    source: h.source,
    metadata: parseMeta(h.metadata),
    embed_text: h.embed_text,
    rag_prefix: h.rag_prefix,
    score: round6(similarity),
    vector_score: round6(h.vector_score ?? similarity),
    composite_score: round6(h.composite_score ?? similarity),
    structural: round6(h.structural ?? 0),
    chain_match: !!h.chain_match,
    match_kind: h.match_kind || 'vector',
  };
}

function buildNextIntentCandidates(merged, transitionFrom) {
  if (!merged.length) return [];
  const byIntent = new Map();
  for (const r of merged) {
    const intent = r.next_intent || r.current_intent || r.intent;
    if (!intent) continue;
    const chainMatch = transitionFrom && r.prev_intent === transitionFrom;
    const weighted = Number(r.composite_score ?? r.score) * (chainMatch ? CHAIN_BOOST : 1);
    const entry = byIntent.get(intent) || {
      intent, score: 0, count: 0, chain_match: false, examples: [],
    };
    entry.score += weighted;
    entry.count += 1;
    entry.chain_match = entry.chain_match || !!chainMatch;
    if (entry.examples.length < 3) entry.examples.push(r.id);
    byIntent.set(intent, entry);
  }
  return [...byIntent.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, NEXT_INTENT_LIMIT)
    .map((c) => ({ ...c, score: round6(c.score) }));
}

function parseMeta(m) {
  if (!m) return {};
  if (typeof m === 'string') { try { return JSON.parse(m); } catch { return {}; } }
  return m;
}
function normFilter(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s || s === 'any' || s === 'all' || s === '*') return null;
  return s;
}
function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}
function round6(n) {
  const num = Number(n);
  return Number.isFinite(num) ? Number(num.toFixed(6)) : null;
}