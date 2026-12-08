// src1/backend/routes/analytics.js
import { Router } from 'express';
import { q, one } from '../db.js';

export const analyticsRouter = Router();

// ─────────────────────────────────────────────────────────────
// Range helper
// ─────────────────────────────────────────────────────────────
function rangeMs(r) {
  switch (r) {
    case '24h': return 24 * 3600 * 1000;
    case '7d':  return 7 * 86400 * 1000;
    case '30d': return 30 * 86400 * 1000;
    case '90d': return 90 * 86400 * 1000;
    default:    return 7 * 86400 * 1000;
  }
}

/* ────────────────────────────────────────────────────────── */
/*  Overview metrics                                           */
/* ────────────────────────────────────────────────────────── */

analyticsRouter.get('/metrics', async (req, res, next) => {
  try {
    const range = (req.query.range || '7d').toString();
    const since = Date.now() - rangeMs(range);

    const [
      totals,
      intents,
      daily,
      tokens,
      feedback,
      topFailed,
      escalations,
    ] = await Promise.all([
      // ── Totals ──────────────────────────────────────────
      // FIX: is_active = TRUE (was is_active = 1)
      one(`SELECT
          (SELECT COUNT(*)::int FROM ai_sessions WHERE deleted_at IS NULL) AS sessions,
          (SELECT COUNT(*)::int FROM ai_messages WHERE deleted_at IS NULL) AS messages,
          (SELECT COUNT(*)::int FROM ai_training WHERE deleted_at IS NULL AND is_active = TRUE) AS training,
          (SELECT COUNT(*)::int FROM ai_intents  WHERE deleted_at IS NULL AND is_active = TRUE) AS intents`),

      // ── Top intents in range ────────────────────────────
      q(
        `SELECT intent, COUNT(*)::int AS count
           FROM ai_messages
          WHERE direction = 'out'
            AND intent IS NOT NULL
            AND intent <> 'unknown'
            AND created_at >= $1
            AND deleted_at IS NULL
          GROUP BY intent
          ORDER BY count DESC
          LIMIT 10`,
        [since]
      ),

      // ── Daily message/session volume ────────────────────
      q(
        `SELECT to_char(to_timestamp(created_at / 1000), 'YYYY-MM-DD') AS day,
                COUNT(*)::int AS messages,
                COUNT(DISTINCT session_id)::int AS sessions
           FROM ai_messages
          WHERE created_at >= $1 AND deleted_at IS NULL
          GROUP BY day
          ORDER BY day ASC`,
        [since]
      ),

      // ── Token usage per day (metadata → tokens) ────────
      q(
        `SELECT to_char(to_timestamp(created_at / 1000), 'YYYY-MM-DD') AS day,
                COALESCE(SUM((meta->'tokens'->>'user')::int), 0)::int  AS user_tokens,
                COALESCE(SUM((meta->'tokens'->>'reply')::int), 0)::int AS reply_tokens,
                COALESCE(SUM((meta->'tokens'->>'total')::int), 0)::int AS total_tokens
           FROM ai_messages
          WHERE direction = 'out'
            AND created_at >= $1
            AND deleted_at IS NULL
            AND meta ? 'tokens'
          GROUP BY day
          ORDER BY day ASC`,
        [since]
      ),

      // ── Feedback counts ─────────────────────────────────
      one(
        `SELECT
            COUNT(*) FILTER (
              WHERE COALESCE(meta->'feedback'->>'feedback', meta->>'feedback') IN ('like', 'up', 'good')
            )::int AS "like",
            COUNT(*) FILTER (
              WHERE COALESCE(meta->'feedback'->>'feedback', meta->>'feedback') IN ('dislike', 'down', 'bad')
            )::int AS dislike
           FROM ai_messages
          WHERE direction = 'out'
            AND deleted_at IS NULL
            AND meta ? 'feedback'
            AND created_at >= $1`,
        [since]
      ),

      // ── Low-confidence intents ──────────────────────────
      q(
        `SELECT intent, COUNT(*)::int AS count
           FROM ai_messages
          WHERE direction = 'out'
            AND intent IS NOT NULL
            AND meta->'classification'->>'score' IS NOT NULL
            AND (meta->'classification'->>'score')::numeric < 0.4
            AND created_at >= $1
            AND deleted_at IS NULL
          GROUP BY intent
          ORDER BY count DESC
          LIMIT 5`,
        [since]
      ),

      // ── Escalations ─────────────────────────────────────
      // FIX: guard against non-boolean strings before casting.
      // PostgreSQL errors if you cast an empty string or 'yes' to boolean.
      q(
        `SELECT intent, COUNT(*)::int AS count
           FROM ai_messages
          WHERE direction = 'out'
            AND meta->>'escalate' ~* '^(true|t|yes|y|1)$'
            AND created_at >= $1
            AND deleted_at IS NULL
          GROUP BY intent
          ORDER BY count DESC
          LIMIT 5`,
        [since]
      ),
    ]);

    res.json({
      range,
      totals:
        totals || { sessions: 0, messages: 0, training: 0, intents: 0 },
      intents,
      daily,
      tokens,
      feedback: feedback || { like: 0, dislike: 0 },
      top_failed: topFailed,
      escalations,
    });
  } catch (e) {
    next(e);
  }
});

/* ────────────────────────────────────────────────────────── */
/*  Recent activity feed                                       */
/* ────────────────────────────────────────────────────────── */

analyticsRouter.get('/metrics/activity', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 30, 200);
    const rows = await q(
      `SELECT m.id,
              m.session_id,
              m.direction,
              m.message,
              m.intent,
              m.meta->'classification'->>'score' AS score,
              CASE COALESCE(m.meta->'feedback'->>'feedback', m.meta->>'feedback')
                WHEN 'up' THEN 'like' WHEN 'good' THEN 'like'
                WHEN 'down' THEN 'dislike' WHEN 'bad' THEN 'dislike'
                ELSE COALESCE(m.meta->'feedback'->>'feedback', m.meta->>'feedback')
              END AS feedback,
              m.created_at
         FROM ai_messages m
        WHERE m.deleted_at IS NULL
        ORDER BY m.created_at DESC
        LIMIT $1`,
      [limit]
    );
    res.json(rows);
  } catch (e) {
    next(e);
  }
});

/* ────────────────────────────────────────────────────────── */
/*  Training coverage by intent                                */
/* ────────────────────────────────────────────────────────── */

analyticsRouter.get('/metrics/coverage', async (_req, res, next) => {
  try {
    // FIX: t.is_active = TRUE (was t.is_active = 1)
    // Also counting properly so `examples`, `rag_chunks`, `promoted`,
    // and `missing_embedding` are non-overlapping by kind.
    const rows = await q(
      `SELECT i.name AS intent,
              i.is_active,
              COUNT(t.id) FILTER (WHERE t.kind = 'example')::int                       AS examples,
              COUNT(t.id) FILTER (WHERE t.kind = 'rag')::int                           AS rag_chunks,
              COUNT(t.id) FILTER (WHERE t.kind = 'promoted')::int                      AS promoted,
              COUNT(t.id) FILTER (WHERE t.embedding IS NULL)::int                      AS missing_embedding
         FROM ai_intents i
         LEFT JOIN ai_training t
           ON t.intent = i.name
          AND t.deleted_at IS NULL
          AND t.is_active = TRUE
        WHERE i.deleted_at IS NULL
        GROUP BY i.name, i.is_active
        ORDER BY i.name ASC`
    );
    res.json(rows);
  } catch (e) {
    next(e);
  }
});
