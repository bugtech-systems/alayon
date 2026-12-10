// src/routes/loopReports.js
// Agent-loop reports: how each stage of the turn loop (customer → retrieve → classify →
// tools → compose → guards → persist) behaves, per store (tenant), from the meta.loop
// record every outbound turn carries (src/langchain/loopRecord.js) and the POS tool audit.
//
//   GET /api/analytics/loop/summary   stage latency, routing, tools, guards, confirmation
//                                     funnel, language, per-intent table, time series
//   GET /api/analytics/loop/stages    the pipeline stages each turn ran, routing, guards, tools,
//                                     tool errors and the confidence histogram
//   GET /api/analytics/loop/flows     intent flow tracing: per-session paths, step links, entries, exits
//   GET /api/analytics/loop/training  feedback and Review decisions over time, memory health, and the
//                                     "train next" ranking of intents
//   GET /api/analytics/loop/turns     filterable turn list (drill-down)
//   GET /api/analytics/loop/turns/:id one turn with its inbound message and loop record
//   GET /api/analytics/loop/export.csv the same turns as CSV, for spreadsheets
import { Router } from 'express';
import { q as dbRows, one as dbOne } from '../db.js';

// Reports always answer: a query that fails (an older database, a missing column) empties
// its own section and is logged, instead of failing the whole report.
const q = (text, params) => dbRows(text, params).catch((e) => { console.error('[loop-reports]', e.message); return []; });
const one = (text, params) => dbOne(text, params).catch((e) => { console.error('[loop-reports]', e.message); return null; });

export const loopReportsRouter = Router();

const DAY = 86_400_000;
const STAGES = ['total', 'customer', 'retrieve', 'classify', 'agent', 'compose', 'persist'];

function range(req) {
  const to = Number(req.query.to) || Date.now();
  const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 365);
  const from = Number(req.query.from) || to - days * DAY;
  return { from, to };
}

/** WHERE clause for outbound turns with a loop record, plus optional filters. */
function turnFilter(req, params) {
  const { from, to } = range(req);
  params.push(from, to);
  const w = [
    `m.deleted_at IS NULL`, `m.direction = 'out'`, `m.meta ? 'loop'`,
    `m.created_at >= $${params.length - 1}`, `m.created_at <= $${params.length}`,
  ];
  const add = (sql, v) => { params.push(v); w.push(sql.replace('?', `$${params.length}`)); };
  if (req.query.channel) add(`m.meta->'loop'->>'channel' = ?`, String(req.query.channel));
  // Eval gate turns and simulations are test traffic; leave them out unless asked for (a
  // session filter asks for that session, simulated or not).
  else if (!req.query.session_id) w.push(`COALESCE(m.meta->'loop'->>'channel', '') NOT IN ('eval', 'simulation')`);
  if (req.query.mode) add(`m.meta->'loop'->>'mode' = ?`, String(req.query.mode));
  if (req.query.intent) add(`m.intent = ?`, String(req.query.intent));
  if (req.query.stage) add(`m.stage = ?`, String(req.query.stage));
  if (req.query.routed_by) add(`m.meta->'loop'->'route'->>'routed_by' = ?`, String(req.query.routed_by));
  if (req.query.guard) add(`jsonb_exists(m.meta->'loop'->'guards', ?)`, String(req.query.guard));
  if (req.query.tool) add(`EXISTS (SELECT 1 FROM jsonb_array_elements(m.meta->'loop'->'tools') t WHERE t->>'tool' = ?)`, String(req.query.tool));
  if (req.query.tool_failed === 'true') w.push(`EXISTS (SELECT 1 FROM jsonb_array_elements(m.meta->'loop'->'tools') t WHERE (t->>'ok')::boolean = false)`);
  if (req.query.lang_mismatch === 'true') w.push(`m.meta->'loop'->'language'->>'match' = 'false'`);
  if (req.query.fatal === 'true') w.push(`m.meta->'loop' ? 'fatal'`);
  if (Number(req.query.slow_ms)) add(`(m.meta->'loop'->'timings'->>'total')::numeric >= ?`, Number(req.query.slow_ms));
  if (req.query.session_id) add(`m.session_id = ?`, String(req.query.session_id));
  if (req.query.q) add(`(m.message ILIKE ? OR EXISTS (SELECT 1 FROM ai_messages i WHERE i.id = m.parent_id AND i.message ILIKE $${params.length}))`, `%${String(req.query.q).slice(0, 100)}%`);
  return w.join(' AND ');
}

const pct = (n, d) => (d ? Math.round((1000 * Number(n)) / Number(d)) / 10 : null);

loopReportsRouter.get('/analytics/loop/summary', async (req, res, next) => {
  try {
    const params = [];
    const where = turnFilter(req, params);
    const { from, to } = range(req);
    const span = to - from;
    const bucketMs = span <= 2 * DAY ? 3_600_000 : DAY;

    const latencyCols = STAGES.map((s) => `
      percentile_cont(0.5)  WITHIN GROUP (ORDER BY (m.meta->'loop'->'timings'->>'${s}')::numeric) AS ${s}_p50,
      percentile_cont(0.9)  WITHIN GROUP (ORDER BY (m.meta->'loop'->'timings'->>'${s}')::numeric) AS ${s}_p90,
      percentile_cont(0.95) WITHIN GROUP (ORDER BY (m.meta->'loop'->'timings'->>'${s}')::numeric) AS ${s}_p95,
      max((m.meta->'loop'->'timings'->>'${s}')::numeric) AS ${s}_max,
      avg((m.meta->'loop'->'timings'->>'${s}')::numeric) AS ${s}_avg`).join(',');

    const [totals, latency, stages, routedBy, guards, tools, toolErrors, confirm, langs, intents, series, models, audit, legacy, transitions] = await Promise.all([
      one(`SELECT count(*)::int AS turns,
                  count(DISTINCT m.session_id)::int AS sessions,
                  count(*) FILTER (WHERE m.meta->'loop' ? 'fatal')::int AS fatal,
                  count(*) FILTER (WHERE m.stage = 'fallback')::int AS fallback,
                  count(*) FILTER (WHERE m.stage = 'handoff')::int AS handoff,
                  count(*) FILTER (WHERE COALESCE(m.meta->'feedback'->>'feedback', m.meta->>'feedback') IN ('up','like','good'))::int AS rated_good,
                  count(*) FILTER (WHERE COALESCE(m.meta->'feedback'->>'feedback', m.meta->>'feedback') IN ('down','dislike','bad'))::int AS rated_bad,
                  count(*) FILTER (WHERE COALESCE(m.meta->'feedback'->>'feedback', m.meta->>'feedback') = 'correction')::int AS corrected,
                  count(*) FILTER (WHERE jsonb_array_length(COALESCE(m.meta->'loop'->'guards','[]')) > 0)::int AS guarded,
                  count(*) FILTER (WHERE jsonb_array_length(COALESCE(m.meta->'loop'->'tools','[]')) > 0)::int AS with_tools,
                  avg((m.meta->'loop'->'route'->>'confidence')::numeric) AS avg_confidence
             FROM ai_messages m WHERE ${where}`, params),
      one(`SELECT ${latencyCols} FROM ai_messages m WHERE ${where}`, params),
      q(`SELECT COALESCE(m.stage,'?') AS key, count(*)::int AS n FROM ai_messages m WHERE ${where} GROUP BY 1 ORDER BY 2 DESC`, params),
      q(`SELECT COALESCE(m.meta->'loop'->'route'->>'routed_by','?') AS key, count(*)::int AS n FROM ai_messages m WHERE ${where} GROUP BY 1 ORDER BY 2 DESC`, params),
      q(`SELECT g AS key, count(*)::int AS n
           FROM ai_messages m, jsonb_array_elements_text(COALESCE(m.meta->'loop'->'guards','[]')) g
          WHERE ${where} GROUP BY 1 ORDER BY 2 DESC`, params),
      q(`SELECT t->>'tool' AS tool, (t->>'write')::boolean AS write,
                count(*)::int AS calls,
                count(*) FILTER (WHERE (t->>'ok')::boolean)::int AS ok,
                count(*) FILTER (WHERE NOT (t->>'ok')::boolean)::int AS failed,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY (t->>'ms')::numeric) AS p50_ms,
                percentile_cont(0.95) WITHIN GROUP (ORDER BY (t->>'ms')::numeric) AS p95_ms
           FROM ai_messages m, jsonb_array_elements(COALESCE(m.meta->'loop'->'tools','[]')) t
          WHERE ${where} GROUP BY 1, 2 ORDER BY 3 DESC`, params),
      q(`SELECT t->>'tool' AS tool, left(t->>'error', 120) AS error, count(*)::int AS n
           FROM ai_messages m, jsonb_array_elements(COALESCE(m.meta->'loop'->'tools','[]')) t
          WHERE ${where} AND NOT (t->>'ok')::boolean GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20`, params),
      one(`SELECT count(*) FILTER (WHERE (m.meta->'loop'->'confirmation'->>'awaiting')::boolean)::int AS asked,
                  count(*) FILTER (WHERE m.meta->'loop'->'confirmation'->>'decision' = 'proceed')::int AS approved,
                  count(*) FILTER (WHERE m.meta->'loop'->'confirmation'->>'decision' = 'cancel')::int AS declined,
                  count(*) FILTER (WHERE (m.meta->'loop'->'confirmation'->>'preview_refused')::boolean)::int AS preview_refused,
                  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(m.meta->'loop'->'tools','[]')) t
                                                  WHERE (t->>'write')::boolean AND (t->>'ok')::boolean))::int AS writes_ok,
                  count(*) FILTER (WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(m.meta->'loop'->'tools','[]')) t
                                                  WHERE (t->>'write')::boolean AND NOT (t->>'ok')::boolean))::int AS writes_failed
             FROM ai_messages m WHERE ${where}`, params),
      q(`SELECT m.meta->'loop'->'language'->>'in' AS lang_in, m.meta->'loop'->'language'->>'out' AS lang_out, count(*)::int AS n
           FROM ai_messages m WHERE ${where} GROUP BY 1, 2 ORDER BY 3 DESC`, params),
      q(`SELECT COALESCE(m.intent,'?') AS intent, count(*)::int AS turns,
                avg((m.meta->'loop'->'route'->>'confidence')::numeric) AS avg_confidence,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY (m.meta->'loop'->'timings'->>'total')::numeric) AS p50_ms,
                percentile_cont(0.95) WITHIN GROUP (ORDER BY (m.meta->'loop'->'timings'->>'total')::numeric) AS p95_ms,
                count(*) FILTER (WHERE m.stage = 'fallback')::int AS fallback,
                count(*) FILTER (WHERE jsonb_array_length(COALESCE(m.meta->'loop'->'guards','[]')) > 0)::int AS guarded,
                count(*) FILTER (WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(m.meta->'loop'->'tools','[]')) t
                                                WHERE NOT (t->>'ok')::boolean))::int AS tool_failed,
                count(*) FILTER (WHERE m.meta->'loop'->'route'->>'routed_by' = 'promoted_override')::int AS overrides,
                count(*) FILTER (WHERE m.meta->'loop'->'language'->>'match' = 'false')::int AS lang_mismatch
           FROM ai_messages m WHERE ${where} GROUP BY 1 ORDER BY 2 DESC`, params),
      q(`SELECT (m.created_at / ${bucketMs}) * ${bucketMs} AS bucket, count(*)::int AS turns,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY (m.meta->'loop'->'timings'->>'total')::numeric) AS p50_ms,
                count(*) FILTER (WHERE m.stage = 'fallback' OR m.meta->'loop' ? 'fatal')::int AS failures,
                count(*) FILTER (WHERE jsonb_array_length(COALESCE(m.meta->'loop'->'guards','[]')) > 0)::int AS guarded
           FROM ai_messages m WHERE ${where} GROUP BY 1 ORDER BY 1`, params),
      q(`SELECT m.meta->'loop'->'models'->>'classify' AS classify, m.meta->'loop'->'models'->>'compose' AS compose, count(*)::int AS n
           FROM ai_messages m WHERE ${where} GROUP BY 1, 2 ORDER BY 3 DESC`, params),
      q(`SELECT tool, count(*)::int AS calls,
                count(*) FILTER (WHERE ok)::int AS ok,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) AS p50_ms,
                percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95_ms
           FROM ai_tool_audit WHERE created_at >= $1 AND created_at <= $2 AND duration_ms IS NOT NULL
          GROUP BY 1 ORDER BY 2 DESC`, [from, to]).catch(() => []),
      one(`SELECT count(*)::int AS n FROM ai_messages m
            WHERE m.deleted_at IS NULL AND m.direction = 'out' AND NOT (m.meta ? 'loop')
              AND m.created_at >= $1 AND m.created_at <= $2`, [from, to]),
      q(`SELECT previous.intent AS from_intent, m.intent AS to_intent, count(*)::int AS turns
           FROM ai_messages m
           JOIN LATERAL (
             SELECT p.intent FROM ai_messages p
              WHERE p.session_id = m.session_id AND p.direction = 'out'
                AND p.deleted_at IS NULL AND p.meta ? 'loop' AND p.created_at >= $1
                AND (p.created_at, p.id) < (m.created_at, m.id)
              ORDER BY p.created_at DESC, p.id DESC LIMIT 1
           ) previous ON true
          WHERE ${where} AND previous.intent IS NOT NULL AND m.intent IS NOT NULL
          GROUP BY 1, 2 ORDER BY 3 DESC, 1, 2 LIMIT 30`, params),
    ]);

    const n = totals?.turns || 0;
    const r = (x) => (x == null ? null : Math.round(Number(x)));
    res.json({
      ok: true,
      range: { from, to, bucket_ms: bucketMs },
      totals: {
        turns: 0, sessions: 0, rated_good: 0, rated_bad: 0, corrected: 0,
        ...totals,
        avg_confidence: totals?.avg_confidence == null ? null : Math.round(Number(totals.avg_confidence) * 100) / 100,
        fallback_rate: pct(totals?.fallback, n),
        fatal_rate: pct(totals?.fatal, n),
        guarded_rate: pct(totals?.guarded, n),
        turns_without_loop_record: legacy?.n || 0,
      },
      latency: STAGES.map((s) => ({
        stage: s,
        p50: r(latency?.[`${s}_p50`]), p90: r(latency?.[`${s}_p90`]), p95: r(latency?.[`${s}_p95`]),
        max: r(latency?.[`${s}_max`]), avg: r(latency?.[`${s}_avg`]),
      })),
      stages,
      routed_by: routedBy,
      guards,
      tools: tools.map((t) => ({ ...t, p50_ms: r(t.p50_ms), p95_ms: r(t.p95_ms), success_rate: pct(t.ok, t.calls) })),
      tool_errors: toolErrors,
      tool_latency: audit.map((a) => ({ ...a, p50_ms: r(a.p50_ms), p95_ms: r(a.p95_ms) })),
      confirmation: confirm || { asked: 0, approved: 0 },
      language: {
        pairs: langs,
        mismatch: langs.filter((l) => l.lang_in && l.lang_in !== 'en' && l.lang_in !== 'unknown' && l.lang_out === 'en')
          .reduce((a, b) => a + b.n, 0),
      },
      intents: intents.map((i) => ({
        ...i,
        avg_confidence: i.avg_confidence == null ? null : Math.round(Number(i.avg_confidence) * 100) / 100,
        p50_ms: r(i.p50_ms), p95_ms: r(i.p95_ms),
      })),
      series: series.map((s) => ({ ...s, bucket: Number(s.bucket), p50_ms: r(s.p50_ms) })),
      transitions,
      models,
    });
  } catch (e) { next(e); }
});

/* ── Agent loop stages: what each pipeline stage did (meta.loop.pipeline) ── */
loopReportsRouter.get('/analytics/loop/stages', async (req, res, next) => {
  try {
    const params = [];
    const where = turnFilter(req, params);
    const [stages, outcomes, routed, guards, tools, toolErrors, confidence] = await Promise.all([
      q(`SELECT p->>'stage' AS stage, count(*)::int AS runs, min(ord)::int AS ord,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY (p->>'ms')::numeric) AS p50_ms,
                percentile_cont(0.95) WITHIN GROUP (ORDER BY (p->>'ms')::numeric) AS p95_ms
           FROM ai_messages m, jsonb_array_elements(COALESCE(m.meta->'loop'->'pipeline','[]')) WITH ORDINALITY AS x(p, ord)
          WHERE ${where} GROUP BY 1 ORDER BY 3`, params),
      q(`SELECT p->>'stage' AS stage, p->'outcome' AS outcome, count(*)::int AS n
           FROM ai_messages m, jsonb_array_elements(COALESCE(m.meta->'loop'->'pipeline','[]')) p
          WHERE ${where} GROUP BY 1, 2`, params),
      q(`SELECT COALESCE(m.meta->'loop'->'route'->>'routed_by','?') AS key, count(*)::int AS n FROM ai_messages m WHERE ${where} GROUP BY 1 ORDER BY 2 DESC`, params),
      q(`SELECT g AS key, count(*)::int AS n FROM ai_messages m, jsonb_array_elements_text(COALESCE(m.meta->'loop'->'guards','[]')) g
          WHERE ${where} GROUP BY 1 ORDER BY 2 DESC`, params),
      q(`SELECT t->>'tool' AS tool, bool_or((t->>'write')::boolean) AS write, count(*)::int AS calls,
                count(*) FILTER (WHERE (t->>'ok')::boolean)::int AS ok,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY (t->>'ms')::numeric) AS p50_ms
           FROM ai_messages m, jsonb_array_elements(COALESCE(m.meta->'loop'->'tools','[]')) t
          WHERE ${where} GROUP BY 1 ORDER BY 3 DESC LIMIT 20`, params),
      q(`SELECT t->>'tool' AS tool, left(t->>'error', 140) AS error, count(*)::int AS n, max(m.id) AS example_turn
           FROM ai_messages m, jsonb_array_elements(COALESCE(m.meta->'loop'->'tools','[]')) t
          WHERE ${where} AND NOT (t->>'ok')::boolean GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 12`, params),
      q(`SELECT least(floor((m.meta->'loop'->'route'->>'confidence')::numeric * 10), 9)::int AS bin,
                count(*)::int AS n, count(*) FILTER (WHERE m.stage = 'fallback')::int AS fallback
           FROM ai_messages m WHERE ${where} AND m.meta->'loop'->'route'->>'confidence' IS NOT NULL GROUP BY 1 ORDER BY 1`, params),
    ]);
    const r = (x) => (x == null ? null : Math.round(Number(x)));
    // Each stage records a small outcome object; count them by a readable label.
    const byStage = new Map();
    for (const o of outcomes) {
      const counts = byStage.get(o.stage) || new Map();
      const label = stageOutcomeLabel(o.stage, o.outcome);
      counts.set(label, (counts.get(label) || 0) + o.n);
      byStage.set(o.stage, counts);
    }
    res.json({
      ok: true,
      stages: stages.map((s) => ({
        stage: s.stage, runs: s.runs, p50_ms: r(s.p50_ms), p95_ms: r(s.p95_ms),
        outcomes: [...(byStage.get(s.stage) || new Map())].map(([outcome, n]) => ({ outcome, n })).sort((a, b) => b.n - a.n).slice(0, 6),
      })),
      routed_by: routed,
      guards,
      tools: tools.map((t) => ({ ...t, p50_ms: r(t.p50_ms), success_rate: pct(t.ok, t.calls) })),
      tool_errors: toolErrors,
      confidence: Array.from({ length: 10 }, (_, bin) => confidence.find((c) => c.bin === bin) || { bin, n: 0, fallback: 0 }),
    });
  } catch (e) { next(e); }
});

const words = (v) => String(v || '').replaceAll('_', ' ');

/** A short label for what a pipeline stage did, from its recorded outcome (pipeline/index.js). */
export function stageOutcomeLabel(stage, o) {
  if (o == null) return 'done';
  if (typeof o !== 'object') return String(o).slice(0, 60);
  switch (stage) {
    case 'context': return `${o.flow || 'open'} flow${o.pending ? ', pending yes/no' : ''}${o.context && o.context !== 'empty' ? `, context from ${o.context}` : ''}`;
    case 'understand': return o.confidence === 0 || o.confidence == null ? `${words(o.action) || 'no action'}, no confidence` : words(o.action) || 'classified';
    case 'plan': return o.reason ? words(o.reason) : o.missing?.length ? `missing ${o.missing.slice(0, 2).join(', ')}` : words(o.action) || 'planned';
    case 'clarify': return o.confirm ? 'asked to confirm' : o.action === 'ask' ? 'asked for details' : o.tools?.length ? `go ahead with ${o.tools.length} tool${o.tools.length === 1 ? '' : 's'}` : words(o.action) || 'go ahead';
    case 'process': return o.tools?.length ? `${o.tools.length} tool${o.tools.length === 1 ? '' : 's'}${o.tools.some?.((t) => t?.ok === false) ? ', one failed' : ''}` : 'no tools';
    case 'respond': return `${words(o.stage) || 'reply'}${o.awaiting ? `, waiting for ${words(o.awaiting)}` : ''}${o.template ? ', template' : ''}`;
    case 'guard': return o.templated ? 'rendered from template' : o.dropped ? `dropped ${o.dropped} unverified value${o.dropped === 1 ? '' : 's'}` : 'reply kept';
    case 'next': return o.next_intent ? 'next intent predicted' : 'no next intent';
    default: return Object.entries(o).filter(([, v]) => v != null && v !== '').slice(0, 2).map(([k, v]) => `${k} ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(', ').slice(0, 60) || 'done';
  }
}

/* ── Intent flows: the order intents follow each other within a session ── */
const OUTCOME = (stage, awaiting) => (stage === 'fallback' || stage === 'handoff' ? 'fallback' : awaiting ? 'asked' : 'answered');

/** Sessions' intent paths: top sequences and step-by-step links (for a flow diagram). */
export function intentFlows(rows, { steps = 5, top = 12 } = {}) {
  const sessions = new Map();
  for (const row of rows) {
    const list = sessions.get(row.session_id) || [];
    list.push(row);
    sessions.set(row.session_id, list);
  }
  const paths = new Map();
  const links = new Map();
  const nodes = new Map();
  const entries = new Map();
  const exits = new Map();
  for (const [sid, turns] of sessions) {
    // A run of the same intent is one step (an order that took three slot questions is still "order").
    const seq = [];
    for (const t of turns) {
      const intent = t.intent || '?';
      if (seq.at(-1)?.intent === intent) { seq.at(-1).turns += 1; seq.at(-1).outcome = OUTCOME(t.stage, t.awaiting); }
      else seq.push({ intent, turns: 1, outcome: OUTCOME(t.stage, t.awaiting) });
    }
    const last = seq.at(-1);
    const end = last.outcome;
    const key = seq.slice(0, steps).map((s) => s.intent).join(' › ') + (seq.length > steps ? ' › …' : '');
    const p = paths.get(key) || { path: seq.slice(0, steps).map((s) => s.intent), more: seq.length > steps, sessions: 0, turns: 0, ended: { answered: 0, asked: 0, fallback: 0 }, example_session: sid };
    p.sessions += 1; p.turns += turns.length; p.ended[end] += 1;
    paths.set(key, p);
    entries.set(seq[0].intent, (entries.get(seq[0].intent) || 0) + 1);
    exits.set(`${last.intent}|${end}`, (exits.get(`${last.intent}|${end}`) || 0) + 1);
    seq.slice(0, steps).forEach((s, i) => {
      const id = `${i}:${s.intent}`;
      const node = nodes.get(id) || { id, step: i, intent: s.intent, sessions: 0, answered: 0, asked: 0, fallback: 0 };
      node.sessions += 1; node[s.outcome] += 1;
      nodes.set(id, node);
      const to = i + 1 < Math.min(seq.length, steps) ? `${i + 1}:${seq[i + 1].intent}` : `end:${i === steps - 1 && seq.length > steps ? 'more' : s.outcome}`;
      const lk = `${id}>${to}`;
      links.set(lk, { from: id, to, sessions: (links.get(lk)?.sessions || 0) + 1 });
    });
  }
  return {
    sessions: sessions.size,
    paths: [...paths.values()].sort((a, b) => b.sessions - a.sessions || b.turns - a.turns).slice(0, top)
      .map((p) => ({ ...p, avg_turns: Math.round((10 * p.turns) / p.sessions) / 10 })),
    nodes: [...nodes.values()].sort((a, b) => a.step - b.step || b.sessions - a.sessions),
    links: [...links.values()].sort((a, b) => b.sessions - a.sessions),
    entries: [...entries].map(([intent, n]) => ({ intent, sessions: n })).sort((a, b) => b.sessions - a.sessions),
    exits: [...exits].map(([k, n]) => { const [intent, outcome] = k.split('|'); return { intent, outcome, sessions: n }; }).sort((a, b) => b.sessions - a.sessions),
  };
}

loopReportsRouter.get('/analytics/loop/flows', async (req, res, next) => {
  try {
    const params = [];
    const where = turnFilter(req, params);
    const rows = await q(`SELECT m.session_id, m.intent, m.stage, m.meta->'loop'->'outcome'->>'awaiting' AS awaiting, m.created_at
                            FROM ai_messages m WHERE ${where} ORDER BY m.session_id, m.created_at, m.id LIMIT 20000`, params);
    res.json({ ok: true, ...intentFlows(rows, { steps: Math.min(Math.max(Number(req.query.steps) || 5, 2), 8) }) });
  } catch (e) { next(e); }
});

/* ── Training: feedback, Review decisions and memory, over time and per intent ── */
loopReportsRouter.get('/analytics/loop/training', async (req, res, next) => {
  try {
    const { from, to } = range(req);
    const bucketMs = to - from <= 2 * DAY ? 3_600_000 : DAY;
    const params = [];
    const where = turnFilter(req, params);
    const [feedback, suggestions, memoryAdded, memory, intents, procedures, pendingInbox] = await Promise.all([
      q(`SELECT (f.created_at / ${bucketMs}) * ${bucketMs} AS bucket,
                count(*) FILTER (WHERE f.feedback IN ('up','like','good'))::int AS good,
                count(*) FILTER (WHERE f.feedback IN ('down','dislike','bad'))::int AS bad,
                count(*) FILTER (WHERE f.feedback = 'correction' OR f.corrected_intent IS NOT NULL OR f.corrected_reply IS NOT NULL)::int AS corrected
           FROM ai_message_feedback f WHERE f.created_at >= $1 AND f.created_at <= $2 GROUP BY 1 ORDER BY 1`, [from, to]).catch(() => []),
      q(`SELECT kind, status, count(*)::int AS n FROM ai_training_suggestions
          WHERE created_at >= $1 AND created_at <= $2 GROUP BY 1, 2`, [from, to]).catch(() => []),
      q(`SELECT (created_at / ${bucketMs}) * ${bucketMs} AS bucket, COALESCE(memory_type, kind) AS store, count(*)::int AS n
           FROM ai_training WHERE deleted_at IS NULL AND created_at >= $1 AND created_at <= $2 GROUP BY 1, 2 ORDER BY 1`, [from, to]).catch(() => []),
      q(`SELECT COALESCE(memory_type, kind) AS store, count(*)::int AS n, count(*) FILTER (WHERE is_active)::int AS active,
                avg(quality) AS avg_quality, count(*) FILTER (WHERE quality < 0.9)::int AS demoted, count(*) FILTER (WHERE quality > 1.05)::int AS boosted
           FROM ai_training WHERE deleted_at IS NULL GROUP BY 1 ORDER BY 2 DESC`).catch(() => []),
      q(`SELECT COALESCE(m.intent,'?') AS intent, count(*)::int AS turns,
                avg((m.meta->'loop'->'route'->>'confidence')::numeric) AS avg_confidence,
                count(*) FILTER (WHERE m.stage = 'fallback')::int AS fallback,
                count(*) FILTER (WHERE m.meta->'loop'->'outcome'->>'awaiting' IS NOT NULL)::int AS asked,
                count(*) FILTER (WHERE COALESCE(m.meta->'feedback'->>'feedback', m.meta->>'feedback') IN ('up','like','good'))::int AS good,
                count(*) FILTER (WHERE COALESCE(m.meta->'feedback'->>'feedback', m.meta->>'feedback') IN ('down','dislike','bad'))::int AS bad,
                count(*) FILTER (WHERE COALESCE(m.meta->'feedback'->>'feedback', m.meta->>'feedback') = 'correction')::int AS corrected,
                count(*) FILTER (WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(m.meta->'loop'->'tools','[]')) t WHERE NOT (t->>'ok')::boolean))::int AS tool_failed,
                (SELECT count(*)::int FROM ai_training e WHERE e.deleted_at IS NULL AND e.is_active AND e.intent = m.intent) AS memory
           FROM ai_messages m WHERE ${where} GROUP BY m.intent ORDER BY 2 DESC LIMIT 40`, params),
      one(`SELECT count(*)::int AS n FROM ai_procedures WHERE deleted_at IS NULL`).catch(() => one(`SELECT count(*)::int AS n FROM ai_procedures`).catch(() => ({ n: 0 }))),
      one(`SELECT count(*)::int AS n FROM ai_training_suggestions WHERE status = 'pending'`).catch(() => ({ n: 0 })),
    ]);
    const rate = (x, n) => (n ? x / n : 0);
    res.json({
      ok: true,
      range: { from, to, bucket_ms: bucketMs },
      feedback: feedback.map((f) => ({ ...f, bucket: Number(f.bucket) })),
      suggestions,
      pending_review: pendingInbox?.n || 0,
      memory_added: memoryAdded.map((m) => ({ ...m, bucket: Number(m.bucket) })),
      memory: [...memory.map((m) => ({ ...m, avg_quality: m.avg_quality == null ? null : Math.round(Number(m.avg_quality) * 100) / 100 })),
        { store: 'procedure', n: procedures?.n || 0, active: procedures?.n || 0, avg_quality: null, demoted: 0, boosted: 0 }],
      // "Train next": the intents where customers most often hit a fallback, a bad rating, a
      // correction or a low-confidence pick, weighted by how often they come up.
      intents: intents.map((i) => {
        const conf = i.avg_confidence == null ? null : Math.round(Number(i.avg_confidence) * 100) / 100;
        const need = rate(i.fallback, i.turns) + rate(i.bad + i.corrected, i.turns) + rate(i.tool_failed, i.turns) * 0.5 + (conf == null ? 0 : Math.max(0, 0.75 - conf));
        return { ...i, avg_confidence: conf, need: Math.round(need * Math.log2(1 + i.turns) * 100) / 100 };
      }).sort((a, b) => b.need - a.need || b.turns - a.turns),
    });
  } catch (e) { next(e); }
});

const TURN_COLUMNS = `m.id, m.session_id, m.contact_number, m.intent, m.stage, m.message AS reply, m.created_at,
  m.meta->'loop' AS loop, m.meta->>'trace_id' AS trace_id,
  (SELECT i.message FROM ai_messages i WHERE i.id = m.parent_id) AS user_text`;

loopReportsRouter.get('/analytics/loop/turns', async (req, res, next) => {
  try {
    const params = [];
    const where = turnFilter(req, params);
    const limit = Math.min(Number(req.query.limit) || 50, 500);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const [rows, total] = await Promise.all([
      q(`SELECT ${TURN_COLUMNS} FROM ai_messages m WHERE ${where} ORDER BY m.created_at DESC LIMIT ${limit} OFFSET ${offset}`, params),
      one(`SELECT count(*)::int AS n FROM ai_messages m WHERE ${where}`, params),
    ]);
    res.json({ ok: true, total: total?.n || 0, limit, offset, turns: rows.map((r) => ({ ...r, created_at: Number(r.created_at) })) });
  } catch (e) { next(e); }
});

loopReportsRouter.get('/analytics/loop/turns/:id', async (req, res, next) => {
  try {
    const turn = await one(`SELECT ${TURN_COLUMNS}, m.meta AS meta FROM ai_messages m WHERE m.id = $1 AND m.direction = 'out'`, [req.params.id]);
    if (!turn) return res.status(404).json({ ok: false, error: 'turn not found' });
    const around = await q(
      `SELECT id, direction, message, intent, stage, created_at FROM ai_messages
        WHERE session_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 20`, [turn.session_id]);
    res.json({ ok: true, turn: { ...turn, created_at: Number(turn.created_at) }, conversation: around.reverse() });
  } catch (e) { next(e); }
});

const csvCell = (v) => {
  if (v == null) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

loopReportsRouter.get('/analytics/loop/export.csv', async (req, res, next) => {
  try {
    const params = [];
    const where = turnFilter(req, params);
    const limit = Math.min(Number(req.query.limit) || 5000, 50_000);
    const rows = await q(`SELECT ${TURN_COLUMNS} FROM ai_messages m WHERE ${where} ORDER BY m.created_at DESC LIMIT ${limit}`, params);
    const header = ['created_at', 'turn_id', 'session_id', 'channel', 'user_text', 'reply', 'intent', 'classifier_intent', 'action',
      'confidence', 'routed_by', 'flow_mode', 'stage', 'awaiting', ...STAGES.map((s) => `ms_${s}`), 'tools', 'tools_failed',
      'guards', 'confirm_awaiting', 'confirm_decision', 'lang_in', 'lang_out', 'lang_match', 'promoted', 'knowledge', 'examples',
      'classify_model', 'compose_model', 'trace_id'];
    const lines = [header.join(',')];
    for (const r of rows) {
      const l = r.loop || {};
      lines.push([
        new Date(Number(r.created_at)).toISOString(), r.id, r.session_id, l.channel, r.user_text, r.reply, r.intent,
        l.route?.classifier_intent, l.route?.action, l.route?.confidence, l.route?.routed_by, l.route?.flow_mode,
        r.stage, l.outcome?.awaiting, ...STAGES.map((s) => l.timings?.[s]),
        (l.tools || []).map((t) => `${t.tool}:${t.ok ? 'ok' : 'fail'}`).join(' '),
        (l.tools || []).filter((t) => !t.ok).map((t) => `${t.tool}: ${t.error}`).join(' | '),
        (l.guards || []).join(' '), l.confirmation?.awaiting, l.confirmation?.decision,
        l.language?.in, l.language?.out, l.language?.match,
        l.retrieval?.promoted, l.retrieval?.knowledge, l.retrieval?.examples,
        l.models?.classify, l.models?.compose, r.trace_id,
      ].map(csvCell).join(','));
    }
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="agent-loop-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(lines.join('\n'));
  } catch (e) { next(e); }
});
