// src/routes/intents.js
import { Router } from 'express';
import { q, one, nowMs, currentTenant } from '../db.js';
import { invalidateTenant } from '../runtime/cache.js';
import * as loggerModule from '../logger.js';
import { listIntents, loadIntent, saveIntent, exportBundle, importBundle, IntentError } from '../intents/intent.js';
import { has as toolExists } from '../tools/index.js';

export const intentsRouter = Router();

const log =
  typeof loggerModule.log === 'function'
    ? loggerModule.log
    : (event, data) => console.log(`[${event}]`, data ?? '');

const TABLE = 'ai_intents';
const who = (req) => req.user?.username || req.user?.id || null;

/* ── Column-type maps ──────────────────────────────────────
 * These MUST match the actual Postgres column types.
 * If a jsonb column is missing from JSON_FIELDS, an object/string
 * value reaches Postgres raw and produces:
 *   "invalid input syntax for type json"
 * If a TEXT[] column is missing from ARRAY_FIELDS, pg will
 * receive a JSON string instead of an array literal.
 */
const JSON_FIELDS = new Set([
  'slot_schema',       // jsonb  — the writable column name
  'slots_schema',      // jsonb  — legacy alias, kept for safety
  'tool_payload_map',  // jsonb
  'metadata',          // jsonb
  'examples',          // jsonb (array of strings/objects)
]);

// Real Postgres TEXT[] columns only.
const ARRAY_FIELDS = new Set([
  'next_intents',
]);

// Default value returned for every array field when the DB value is missing.
const ARRAY_FIELD_DEFAULTS = {
  next_intents: [],
};

/* ── Helpers ─────────────────────────────────────────────── */

function logPayload(label, payload) {
  const status = payload?.status ?? 'unknown';
  const message = payload?.message ?? '(no message)';
  const extra = {};
  if (Array.isArray(payload?.data)) extra.count = payload.data.length;
  if (payload?.meta) extra.meta = payload.meta;

  console.log(`[intents] ${label} -> status=${status} message="${message}"`, extra);
}

function sendJson(res, httpStatus, payload) {
  logPayload(`${res.req?.method || 'REQ'} ${res.req?.originalUrl || ''}`, payload);
  return res.status(httpStatus).json(payload);
}

function sendError(res, httpStatus, message, extra = {}) {
  const payload = { status: 'error', message, ...extra };
  console.error(
    `[intents] ${res.req?.method || 'REQ'} ${res.req?.originalUrl || ''} -> status=${httpStatus} message="${message}"`,
    extra,
  );
  return res.status(httpStatus).json(payload);
}

/**
 * Coerce a DB-returned value for an array field into a real JS array.
 * Always returns an array (possibly empty) — never null/undefined/string.
 */
function coerceArray(field, raw) {
  if (Array.isArray(raw)) return raw;

  if (raw == null) {
    return ARRAY_FIELD_DEFAULTS[field]
      ? [...ARRAY_FIELD_DEFAULTS[field]]
      : [];
  }

  if (typeof raw === 'string') {
    // 1) JSON-encoded array string
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch { /* fall through */ }

    // 2) Postgres array literal: {a,b,c}
    if (raw.startsWith('{') && raw.endsWith('}')) {
      const inner = raw.slice(1, -1).trim();
      if (inner === '') return [];
      return inner
        .split(',')
        .map((s) => s.trim().replace(/^"|"$/g, ''))
        .filter((s) => s.length > 0);
    }

    // 3) Bare string -> single-element array
    return raw.length ? [raw] : [];
  }

  // Anything else (object/number) — wrap as single element.
  return [raw];
}

/**
 * Normalize a DB row back into API shape.
 *
 * - jsonb fields are parsed if still strings (legacy rows)
 * - TEXT[] fields are guaranteed to be arrays (never null/undefined)
 */
function fromDbRow(row) {
  if (!row) return row;
  const out = { ...row };

  for (const f of JSON_FIELDS) {
    if (typeof out[f] === 'string') {
      try { out[f] = JSON.parse(out[f]); } catch { /* keep raw */ }
    }
  }

  for (const f of ARRAY_FIELDS) {
    out[f] = coerceArray(f, out[f]);
  }

  return out;
}

/* ── GET /intents ────────────────────────────────────────── */
// Each Intent with its phrasings (as `examples`, the form's older name) and Procedure.
intentsRouter.get('/intents', async (req, res) => {
  try {
    const includeDeleted = String(req.query.include_deleted) === 'true';
    const onlyDeleted    = String(req.query.only_deleted) === 'true';
    const active         = req.query.active;
    const scope          = req.query.scope && req.query.scope !== 'default' ? String(req.query.scope) : null;
    const limit          = Math.min(parseInt(req.query.limit, 10) || 100, 1000);
    const offset         = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const statuses       = active === 'true' ? ['active'] : active === 'false' ? ['draft', 'retired'] : null;
    const rows = await listIntents({ statuses, includeDeleted, onlyDeleted, scope, limit, offset });
    return sendJson(res, 200, {
      status: 'ok',
      message: `Fetched ${rows.length} intent(s)`,
      data: rows,
      meta: { scope, includeDeleted, onlyDeleted, active, limit, offset },
    });
  } catch (err) {
    console.error('[intents] GET /intents failed', err);
    return sendError(res, 500, err.message || 'Failed to list intents');
  }
});

/* ── GET /intents/export ─────────────────────────────────── */
// A versioned file with the Store's live and draft Intents (or ?names=a,b) and the tools they use.
intentsRouter.get('/intents/export', async (req, res) => {
  try {
    const names = String(req.query.names || '').split(',').map((n) => n.trim()).filter(Boolean);
    const bundle = await exportBundle(names);
    res.setHeader('Content-Disposition', `attachment; filename="intents-${new Date().toISOString().slice(0, 10)}.json"`);
    return res.json(bundle);
  } catch (err) {
    console.error('[intents] GET /intents/export failed', err);
    return sendError(res, 500, err.message || 'Failed to export intents');
  }
});

/* ── POST /intents/import ────────────────────────────────── */
// Body { bundle, dry_run }. A dry run (the default) only says what would happen; imported
// Intents arrive as drafts.
intentsRouter.post('/intents/import', async (req, res) => {
  try {
    const dryRun = req.body?.dry_run !== false;
    const out = await importBundle(req.body?.bundle, {
      dryRun, by: req.user?.username || req.user?.id || null, toolExists,
    });
    return res.status(dryRun ? 200 : 201).json(out);
  } catch (err) {
    if (err instanceof IntentError) return sendError(res, err.status, err.message, { code: 'VALIDATION' });
    console.error('[intents] POST /intents/import failed', err);
    return sendError(res, 500, err.message || 'Failed to import intents');
  }
});

/* ── POST /intents/bulk ──────────────────────────────────── */
intentsRouter.post('/intents/bulk', async (req, res) => {
  try {
    const body = req.body || {};
    const items = Array.isArray(body) ? body : body.items;

    if (!Array.isArray(items)) {
      return sendError(res, 400, 'Request body must be an array of intents or { items: [...] }');
    }
    if (items.length === 0) {
      return sendError(res, 400, 'No intents provided for bulk import');
    }

    const mode = String((Array.isArray(body) ? 'insert' : body.mode) || 'insert').toLowerCase();
    if (!['insert', 'upsert'].includes(mode)) {
      return sendError(res, 400, `Invalid mode "${mode}". Use "insert" or "upsert".`);
    }
    const stopOnError = Array.isArray(body) ? false : body.stop_on_error === true;

    const results = {
      total: items.length,
      inserted: 0,
      updated: 0,
      skipped: 0,
      failed: 0,
      errors: [],
      ids: [],
    };

    for (let i = 0; i < items.length; i++) {
      const item = items[i] || {};
      try {
        // Match by id, else by name: seed files (data/intents.json) carry no ids, and
        // names are unique per Store (uniq_ai_intents_tenant_name; RLS scopes the lookup).
        const existing = item.id ? await loadIntent(item.id) : (item.name ? await loadIntent(String(item.name)) : null);
        if (existing && mode === 'insert') {
          results.skipped += 1;
          results.errors.push({ index: i, id: existing.id, message: 'Already exists (skipped)' });
          continue;
        }
        const { id: _given, ...fields } = item;
        const saved = await saveIntent(existing ? { ...fields, id: existing.id } : fields, { by: who(req), reason: existing ? 'bulk_update' : 'bulk_create' });
        results[existing ? 'updated' : 'inserted'] += 1;
        results.ids.push(saved.id);
      } catch (err) {
        results.failed += 1;
        results.errors.push({
          index: i,
          id: item?.id,
          name: item?.name,
          message: err.message,
          code: err.code,
        });
        if (stopOnError) {
          console.error('[intents] POST /intents/bulk stopped on error', err);
          return sendError(res, 400, `Bulk import stopped at index ${i}: ${err.message}`, {
            results,
          });
        }
      }
    }

    log('intents.bulk', {
      mode,
      total: results.total,
      inserted: results.inserted,
      updated: results.updated,
      skipped: results.skipped,
      failed: results.failed,
    });

    const httpStatus = results.failed > 0
      ? (results.inserted + results.updated > 0 ? 207 : 400)
      : 201;

    return sendJson(res, httpStatus, {
      status: results.failed > 0 ? 'partial' : 'ok',
      message: `Bulk import (${mode}): ${results.inserted} inserted, ${results.updated} updated, ${results.skipped} skipped, ${results.failed} failed`,
      data: results,
    });
  } catch (err) {
    console.error('[intents] POST /intents/bulk failed', err);
    return sendError(res, 500, err.message || 'Failed to bulk import intents');
  }
});

/* ── GET /intents/:id ────────────────────────────────────── */
intentsRouter.get('/intents/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const intent = await loadIntent(id, { includeDeleted: true });
    if (!intent) return sendError(res, 404, `Intent ${id} not found`, { id });
    return sendJson(res, 200, { status: 'ok', message: `Fetched intent ${id}`, data: intent });
  } catch (err) {
    console.error('[intents] GET /intents/:id failed', err);
    return sendError(res, 500, err.message || 'Failed to fetch intent', { id: req.params.id });
  }
});

/* ── POST /intents, PUT/PATCH /intents/:id ─────────────────── */
// Both save through the Intent module: validated, versioned, phrasings trained, cache cleared.
function intentError(res, err, label) {
  if (err instanceof IntentError) return sendError(res, err.status, err.message, { code: err.status === 409 ? 'CONFLICT' : 'VALIDATION' });
  console.error(`[intents] ${label} failed`, err);
  return sendError(res, 500, err.message || 'Failed to save intent');
}

intentsRouter.post('/intents', async (req, res) => {
  try {
    const { id: _ignored, ...body } = req.body || {};
    const saved = await saveIntent(body, { by: who(req), reason: 'create' });
    log('intents.create', { id: saved.id, name: saved.name, scope: saved.scope });
    return sendJson(res, 201, { status: 'ok', message: `Created intent ${saved.id}`, data: saved });
  } catch (err) {
    return intentError(res, err, 'POST /intents');
  }
});

async function updateIntent(req, res) {
  try {
    const saved = await saveIntent({ ...(req.body || {}), id: req.params.id }, { by: who(req), reason: 'edit' });
    log('intents.update', { id: saved.id, fields: Object.keys(req.body || {}) });
    return sendJson(res, 200, { status: 'ok', message: `Updated intent ${saved.id}`, data: saved });
  } catch (err) {
    return intentError(res, err, 'PATCH /intents/:id');
  }
}

intentsRouter.put('/intents/:id', updateIntent);
intentsRouter.patch('/intents/:id', updateIntent);

/* ── DELETE /intents/:id ─────────────────────────────────── */
intentsRouter.delete('/intents/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const hard = String(req.query.hard) === 'true';

    const existing = await one(`SELECT id FROM ${TABLE} WHERE id = $1`, [id]);
    if (!existing) {
      return sendError(res, 404, `Intent ${id} not found`, { id });
    }

    if (hard) {
      await q(`DELETE FROM ${TABLE} WHERE id = $1`, [id]);
      log('intents.delete', { id, hard: true });
      return sendJson(res, 200, {
        status: 'ok',
        message: `Hard-deleted intent ${id}`,
        data: { id, hard: true },
      });
    }

    const now = nowMs();
    await q(
      `UPDATE ${TABLE} SET deleted_at = $1, updated_at = $2 WHERE id = $3`,
      [now, now, id],
    );
    await invalidateTenant(currentTenant()).catch(() => {});
    log('intents.delete', { id, hard: false });

    return sendJson(res, 200, {
      status: 'ok',
      message: `Soft-deleted intent ${id}`,
      data: { id, hard: false, deleted_at: now },
    });
  } catch (err) {
    console.error('[intents] DELETE /intents/:id failed', err);
    return sendError(res, 500, err.message || 'Failed to delete intent', { id: req.params.id });
  }
});

/* ── POST /intents/:id/restore ───────────────────────────── */
intentsRouter.post('/intents/:id/restore', async (req, res) => {
  try {
    const { id } = req.params;
    const row = await one(`SELECT id, deleted_at FROM ${TABLE} WHERE id = $1`, [id]);
    if (!row) {
      return sendError(res, 404, `Intent ${id} not found`, { id });
    }
    if (!row.deleted_at) {
      return sendError(res, 400, `Intent ${id} is not deleted`, { id });
    }

    const now = nowMs();
    await q(
      `UPDATE ${TABLE} SET deleted_at = NULL, updated_at = $1 WHERE id = $2`,
      [now, id],
    );

    const restored = await one(`SELECT * FROM ${TABLE} WHERE id = $1`, [id]);
    await invalidateTenant(currentTenant()).catch(() => {});
    log('intents.restore', { id });

    return sendJson(res, 200, {
      status: 'ok',
      message: `Restored intent ${id}`,
      data: fromDbRow(restored),
    });
  } catch (err) {
    console.error('[intents] POST /intents/:id/restore failed', err);
    return sendError(res, 500, err.message || 'Failed to restore intent', { id: req.params.id });
  }
});

/* ── POST /intents/bulk-delete ───────────────────────────── */
intentsRouter.post('/intents/bulk-delete', async (req, res) => {
  try {
    const body = req.body || {};
    const rawIds = Array.isArray(body?.ids) ? body.ids : [];
    const hard = body?.hard === true;

    if (!Array.isArray(rawIds)) {
      return sendError(res, 400, 'Request body must include "ids" as an array');
    }

    const ids = [...new Set(
      rawIds
        .map((v) => (typeof v === 'string' ? v.trim() : null))
        .filter((v) => v && v.length > 0),
    )];

    if (ids.length === 0) {
      return sendError(res, 400, 'No valid intent ids provided for bulk delete');
    }
    if (ids.length > 500) {
      return sendError(res, 400, 'Too many ids in a single bulk delete (max 500)');
    }

    const results = {
      hard,
      total: ids.length,
      deleted: 0,
      not_found: 0,
      failed: 0,
      ids: [],
      errors: [],
    };

    let existingIds = [];
    try {
      const rows = await q(
        `SELECT id FROM ${TABLE} WHERE id = ANY($1::text[])`,
        [ids],
      );
      existingIds = rows.map((r) => r.id);
    } catch (err) {
      console.error('[intents] bulk-delete preflight failed', err);
      return sendError(res, 500, err.message || 'Failed to resolve intent ids');
    }

    const existingSet = new Set(existingIds);

    for (const id of ids) {
      if (!existingSet.has(id)) {
        results.not_found += 1;
        results.errors.push({ id, message: `Intent ${id} not found` });
        continue;
      }

      try {
        if (hard) {
          await q(`DELETE FROM ${TABLE} WHERE id = $1`, [id]);
        } else {
          const now = nowMs();
          await q(
            `UPDATE ${TABLE}
                SET deleted_at = $1, updated_at = $2
              WHERE id = $3 AND deleted_at IS NULL`,
            [now, now, id],
          );
        }
        results.deleted += 1;
        results.ids.push(id);
      } catch (err) {
        results.failed += 1;
        results.errors.push({
          id,
          message: err.message || 'Delete failed',
          code: err.code,
        });
      }
    }

    log('intents.bulk_delete', {
      hard,
      total: results.total,
      deleted: results.deleted,
      not_found: results.not_found,
      failed: results.failed,
    });

    const status =
      results.failed > 0 || results.not_found > 0 ? 'partial' : 'ok';
    const httpStatus = status === 'ok' ? 200 : 207;

    const kind = hard ? 'hard' : 'soft';
    return sendJson(res, httpStatus, {
      status,
      message: `Bulk delete (${kind}): ${results.deleted} deleted, ${results.not_found} not found, ${results.failed} failed`,
      data: results,
    });
  } catch (err) {
    console.error('[intents] POST /intents/bulk-delete failed', err);
    return sendError(
      res,
      500,
      err.message || 'Failed to bulk delete intents',
    );
  }
});

/* ── POST /intents/bulk-restore ──────────────────────────── */
intentsRouter.post('/intents/bulk-restore', async (req, res) => {
  try {
    const body = req.body || {};
    const rawIds = Array.isArray(body?.ids) ? body.ids : [];

    if (!Array.isArray(rawIds)) {
      return sendError(res, 400, 'Request body must include "ids" as an array');
    }

    const ids = [...new Set(
      rawIds
        .map((v) => (typeof v === 'string' ? v.trim() : null))
        .filter((v) => v && v.length > 0),
    )];

    if (ids.length === 0) {
      return sendError(res, 400, 'No valid intent ids provided for bulk restore');
    }
    if (ids.length > 500) {
      return sendError(res, 400, 'Too many ids in a single bulk restore (max 500)');
    }

    const results = {
      total: ids.length,
      restored: 0,
      not_found: 0,
      not_deleted: 0,
      failed: 0,
      ids: [],
      errors: [],
    };

    let existingRows = [];
    try {
      existingRows = await q(
        `SELECT id, deleted_at FROM ${TABLE} WHERE id = ANY($1::text[])`,
        [ids],
      );
    } catch (err) {
      console.error('[intents] bulk-restore preflight failed', err);
      return sendError(res, 500, err.message || 'Failed to resolve intent ids');
    }

    const existingMap = new Map(existingRows.map((r) => [r.id, r]));

    for (const id of ids) {
      const row = existingMap.get(id);

      if (!row) {
        results.not_found += 1;
        results.errors.push({ id, message: `Intent ${id} not found` });
        continue;
      }
      if (!row.deleted_at) {
        results.not_deleted += 1;
        results.errors.push({ id, message: `Intent ${id} is not deleted` });
        continue;
      }

      try {
        const now = nowMs();
        await q(
          `UPDATE ${TABLE}
              SET deleted_at = NULL, updated_at = $1
            WHERE id = $2 AND deleted_at IS NOT NULL`,
          [now, id],
        );
        results.restored += 1;
        results.ids.push(id);
      } catch (err) {
        results.failed += 1;
        results.errors.push({
          id,
          message: err.message || 'Restore failed',
          code: err.code,
        });
      }
    }

    log('intents.bulk_restore', {
      total: results.total,
      restored: results.restored,
      not_found: results.not_found,
      not_deleted: results.not_deleted,
      failed: results.failed,
    });

    const status =
      results.failed > 0 || results.not_found > 0 || results.not_deleted > 0
        ? 'partial'
        : 'ok';
    const httpStatus = status === 'ok' ? 200 : 207;

    return sendJson(res, httpStatus, {
      status,
      message: `Bulk restore: ${results.restored} restored, ${results.not_found} not found, ${results.not_deleted} not deleted, ${results.failed} failed`,
      data: results,
    });
  } catch (err) {
    console.error('[intents] POST /intents/bulk-restore failed', err);
    return sendError(
      res,
      500,
      err.message || 'Failed to bulk restore intents',
    );
  }
});

/* ── Router-level error handler ──────────────────────────── */
intentsRouter.use((err, req, res, next) => {
  const httpStatus = err.status || 500;
  const message = err.message || 'Internal Server Error';
  console.error(
    `[intents] ${req.method} ${req.originalUrl} -> status=${httpStatus} message="${message}"`,
    { code: err.code, stack: err.stack },
  );
  if (res.headersSent) return next(err);
  return res.status(httpStatus).json({
    status: 'error',
    message,
    code: err.code,
  });
});
