// src/routes/stores.js
// Running the agent across stores. Every POS store is its own AI tenant with its own
// intents, training and settings; these routes look across the stores the caller belongs to.
//
//   GET  /api/stores/overview   per store: agent on/off, train mode, intents, training rows,
//                               last 7 days of turns (fallback rate, p50 latency, guards),
//                               last scenario run
//   POST /api/stores/copy       { from_tenant, to_tenant, intents?: [names] | 'all', training?: boolean }
//                               copy intents (by name, as new versions) and approved training
//                               examples from one store to another; owner/manager in both
import { Router } from 'express';
import crypto from 'node:crypto';
import { z } from 'zod';
import { q, one, withTenant, pool } from '../db.js';
import { listPosTenants } from '../pos/tenants.js';
import { invalidateTenant } from '../runtime/cache.js';

export const storesRouter = Router();

async function membershipsOf(user) {
  return q(`SELECT tenant_id, role FROM user_memberships($1)`, [user.id]);
}

storesRouter.get('/stores/overview', async (req, res, next) => {
  try {
    const [members, tenants] = await Promise.all([membershipsOf(req.user), listPosTenants()]);
    const since = Date.now() - 7 * 86_400_000;
    const stores = [];
    for (const m of members) {
      const t = tenants.find((x) => x.tenant_id === m.tenant_id) || { tenant_id: m.tenant_id, name: m.tenant_id };
      // eslint-disable-next-line no-await-in-loop
      const stats = await withTenant(m.tenant_id, async () => {
        const [settings, intents, training, turns, run] = await Promise.all([
          one(`SELECT enabled, auto_respond, train_mode FROM ai_settings WHERE tenant_id = app_tenant() AND deleted_at IS NULL LIMIT 1`),
          one(`SELECT count(*) FILTER (WHERE is_active)::int AS active, count(*)::int AS total FROM ai_intents WHERE deleted_at IS NULL`),
          one(`SELECT count(*) FILTER (WHERE is_active)::int AS active, count(*) FILTER (WHERE kind = 'promoted' AND is_active)::int AS promoted
                 FROM ai_training WHERE deleted_at IS NULL`),
          one(`SELECT count(*)::int AS turns, count(DISTINCT session_id)::int AS sessions,
                      count(*) FILTER (WHERE stage = 'fallback')::int AS fallback,
                      count(*) FILTER (WHERE jsonb_array_length(COALESCE(meta->'loop'->'guards','[]')) > 0)::int AS guarded,
                      percentile_cont(0.5) WITHIN GROUP (ORDER BY (meta->'loop'->'timings'->>'total')::numeric) AS p50_ms
                 FROM ai_messages WHERE deleted_at IS NULL AND direction = 'out' AND created_at >= $1`, [since]),
          one(`SELECT id, status, summary, started_at FROM ai_eval_runs WHERE kind = 'scenarios' ORDER BY created_at DESC LIMIT 1`),
        ]);
        return { settings, intents, training, turns, run };
      });
      stores.push({
        tenant_id: m.tenant_id,
        role: m.role,
        name: t.name,
        pos_store_id: t.pos_store_id || null,
        pos_store_slug: t.pos_store_slug || null,
        business_type: t.business_type || null,
        template_tenant: t.template_tenant || null,
        current: m.tenant_id === req.user.tenant_id,
        agent: {
          enabled: stats.settings?.enabled ?? null,
          auto_respond: stats.settings?.auto_respond ?? null,
          train_mode: stats.settings?.train_mode || 'off',
        },
        intents: stats.intents,
        training: stats.training,
        last_7_days: {
          ...stats.turns,
          p50_ms: stats.turns?.p50_ms == null ? null : Math.round(Number(stats.turns.p50_ms)),
          fallback_rate: stats.turns?.turns ? Math.round((1000 * stats.turns.fallback) / stats.turns.turns) / 10 : null,
        },
        last_scenario_run: stats.run ? {
          id: stats.run.id, status: stats.run.status, started_at: Number(stats.run.started_at),
          pass_rate: stats.run.summary?.pass_rate ?? null, hard_rate: stats.run.summary?.hard_checks?.rate ?? null,
        } : null,
      });
    }
    res.json({ ok: true, stores });
  } catch (e) { next(e); }
});

const CopyBody = z.object({
  from_tenant: z.string().regex(/^[a-z0-9_-]{3,64}$/),
  to_tenant: z.string().regex(/^[a-z0-9_-]{3,64}$/),
  intents: z.union([z.literal('all'), z.array(z.string().min(1)).max(200)]).optional(),
  training: z.boolean().optional(),
});

const INTENT_COPY_COLUMNS = ['scope', 'description', 'priority', 'model_name', 'system_prompt', 'response_template', 'temperature',
  'confidence_threshold', 'flow_mode', 'is_terminal', 'next_intents', 'exit_prompt', 'fallback_intent', 'fallback_message',
  'slot_schema', 'tool_name', 'tool_payload_map', 'requires_tool', 'confirmation_required', 'confirmation_template',
  'examples', 'is_active', 'metadata'];
const JSON_COLS = new Set(['slot_schema', 'tool_payload_map', 'examples', 'metadata']);

storesRouter.post('/stores/copy', async (req, res, next) => {
  try {
    const body = CopyBody.parse(req.body || {});
    if (body.from_tenant === body.to_tenant) return res.status(400).json({ ok: false, error: 'pick two different stores' });
    const members = await membershipsOf(req.user);
    const can = (t) => members.some((m) => m.tenant_id === t && ['owner', 'manager'].includes(m.role));
    if (!can(body.from_tenant) || !can(body.to_tenant)) {
      return res.status(403).json({ ok: false, error: 'you must be an owner or manager of both stores' });
    }

    const client = await pool.connect();
    const summary = { intents_created: 0, intents_updated: 0, training_added: 0, training_skipped: 0 };
    try {
      await client.query('BEGIN');
      const as = (t) => client.query(`SELECT set_config('app.tenant_id', $1, true)`, [t]);
      const now = Date.now();

      if (body.intents) {
        await as(body.from_tenant);
        const src = (await client.query(
          `SELECT * FROM ai_intents WHERE deleted_at IS NULL ${body.intents === 'all' ? '' : 'AND name = ANY($1)'}`,
          body.intents === 'all' ? [] : [body.intents])).rows;
        await as(body.to_tenant);
        for (const row of src) {
          const vals = INTENT_COPY_COLUMNS.map((c) => (JSON_COLS.has(c) && row[c] != null ? JSON.stringify(row[c]) : row[c]));
          // eslint-disable-next-line no-await-in-loop
          const cur = (await client.query(`SELECT id, version FROM ai_intents WHERE name = $1 AND deleted_at IS NULL`, [row.name])).rows[0];
          if (cur) {
            // eslint-disable-next-line no-await-in-loop
            await client.query(
              `UPDATE ai_intents SET ${INTENT_COPY_COLUMNS.map((c, i) => `${c} = $${i + 1}`).join(', ')},
                      version = COALESCE(version, 1) + 1, updated_at = $${INTENT_COPY_COLUMNS.length + 1},
                      provenance = COALESCE(provenance, '{}'::jsonb) || $${INTENT_COPY_COLUMNS.length + 2}::jsonb
                WHERE id = $${INTENT_COPY_COLUMNS.length + 3}`,
              [...vals, now, JSON.stringify({ copied_from: body.from_tenant, copied_by: req.user.id, copied_at: now }), cur.id]);
            summary.intents_updated += 1;
          } else {
            const id = `int_${now.toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
            // eslint-disable-next-line no-await-in-loop
            await client.query(
              `INSERT INTO ai_intents (id, tenant_id, name, ${INTENT_COPY_COLUMNS.join(', ')}, version, status, provenance, created_at, updated_at)
               VALUES ($1, $2, $3, ${INTENT_COPY_COLUMNS.map((_, i) => `$${i + 4}`).join(', ')}, 1, $${INTENT_COPY_COLUMNS.length + 4},
                       $${INTENT_COPY_COLUMNS.length + 5}::jsonb, $${INTENT_COPY_COLUMNS.length + 6}, $${INTENT_COPY_COLUMNS.length + 6})`,
              [id, body.to_tenant, row.name, ...vals, row.status || 'active',
                JSON.stringify({ copied_from: body.from_tenant, copied_by: req.user.id, copied_at: now }), now]);
            summary.intents_created += 1;
          }
        }
      }

      if (body.training) {
        await as(body.from_tenant);
        const src = (await client.query(
          `SELECT * FROM ai_training WHERE deleted_at IS NULL AND is_active ${Array.isArray(body.intents) ? 'AND COALESCE(current_intent, intent) = ANY($1)' : ''}`,
          Array.isArray(body.intents) ? [body.intents] : [])).rows;
        await as(body.to_tenant);
        const cols = (await client.query(
          `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ai_training'`)).rows;
        for (const row of src) {
          // eslint-disable-next-line no-await-in-loop
          const dup = (await client.query(
            `SELECT 1 FROM ai_training WHERE deleted_at IS NULL AND user_text = $1 AND COALESCE(current_intent, intent) IS NOT DISTINCT FROM $2 AND kind = $3 LIMIT 1`,
            [row.user_text, row.current_intent || row.intent, row.kind])).rows[0];
          if (dup) { summary.training_skipped += 1; continue; }
          const out = { ...row, id: `trn_${now.toString(36)}_${crypto.randomBytes(5).toString('hex')}`, tenant_id: body.to_tenant,
            created_at: now, updated_at: now, metadata: { ...(row.metadata || {}), copied_from: body.from_tenant, copied_by: req.user.id } };
          const names = cols.map((c) => c.column_name).filter((c) => c in out);
          const vals = names.map((c) => {
            const type = cols.find((x) => x.column_name === c).data_type;
            return out[c] != null && (type === 'jsonb' || type === 'json') ? JSON.stringify(out[c]) : out[c];
          });
          // eslint-disable-next-line no-await-in-loop
          await client.query(`INSERT INTO ai_training (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`, vals);
          summary.training_added += 1;
        }
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    await invalidateTenant(body.to_tenant).catch(() => {});
    res.json({ ok: true, ...summary });
  } catch (e) {
    if (e?.name === 'ZodError') return res.status(400).json({ ok: false, error: 'invalid request', issues: e.issues });
    next(e);
  }
});
