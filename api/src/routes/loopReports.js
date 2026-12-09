// src/routes/loopReports.js
// Agent-loop reports: how each stage of the turn loop (customer → retrieve → classify →
// tools → compose → guards → persist) behaves, per store (tenant), from the meta.loop
// record every outbound turn carries (src/langchain/loopRecord.js) and the POS tool audit.
//
//   GET /api/analytics/loop/summary   stage latency, routing, tools, guards, confirmation
//                                     funnel, language, per-intent table, time series
//   GET /api/analytics/loop/turns     filterable turn list (drill-down)
//   GET /api/analytics/loop/turns/:id one turn with its inbound message and loop record
//   GET /api/analytics/loop/export.csv the same turns as CSV, for spreadsheets
import { Router } from 'express';
import { q, one } from '../db.js';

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
      confirmation: confirm,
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
