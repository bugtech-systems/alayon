// src/routes/intents.js
import { Router } from 'express';
import { q, one, nowMs, newId, tx, currentTenant } from '../db.js';
import { invalidateTenant } from '../runtime/cache.js';
import * as loggerModule from '../logger.js';
import { templateSyntaxError } from '../langchain/responsePlan.js';

export const intentsRouter = Router();

const log =
  typeof loggerModule.log === 'function'
    ? loggerModule.log
    : (event, data) => console.log(`[${event}]`, data ?? '');

const TABLE = 'ai_intents';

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

const WRITABLE_FIELDS = [
  'name', 'description', 'scope', 'is_active',
  'slot_schema', 'tool_payload_map', 'examples', 'metadata', 'next_intents',
  'tool_name', 'priority', 'confidence_threshold', 'flow_mode',
  'model_name', 'requires_tool',  'is_terminal', 'temperature',
  'system_prompt', 'response_template',
  // Write intents ask the customer to confirm before the tool runs (langchainAgent reads these).
  'confirmation_required', 'confirmation_template',
  'fallback_intent', 'fallback_message', 'exit_prompt',
];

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
 * Produce a *guaranteed* string of valid JSON text for a jsonb parameter.
 * - objects / arrays / numbers / booleans -> JSON.stringify
 * - null                                   -> null (Postgres NULL)
 * - strings: if already valid JSON, keep as-is; otherwise encode as a
 *   JSON string literal so Postgres never sees malformed text.
 */
function safeJsonb(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'string') {
    try { JSON.parse(value); return value; } catch { /* not valid JSON */ }
    return JSON.stringify(value); // encode the string safely
  }
  try {
    return JSON.stringify(value);
  } catch {
    return 'null'; // JSON.stringify failed (BigInt/circular); store SQL NULL
  }
}

/**
 * Normalize a JS value for a Postgres parameter.
 *
 * - JSON_FIELDS  -> guaranteed valid JSON text (jsonb columns)
 * - ARRAY_FIELDS -> real JS array of strings (pg encodes TEXT[] natively)
 * - everything else passes through untouched
 */
function toDbValue(field, value) {
  if (value === undefined) return undefined;
  if (value === null) return null;

  if (JSON_FIELDS.has(field)) {
    return safeJsonb(value);
  }

  if (ARRAY_FIELDS.has(field)) {
    if (!Array.isArray(value)) {
      if (typeof value === 'string') {
        // JSON-array string?
        try {
          const parsed = JSON.parse(value);
          if (Array.isArray(parsed)) {
            return parsed.map((v) => (v == null ? null : String(v)));
          }
        } catch { /* fall through */ }

        // Postgres literal: {a,b,c}
        if (value.startsWith('{') && value.endsWith('}')) {
          const inner = value.slice(1, -1).trim();
          if (inner === '') return [];
          return inner
            .split(',')
            .map((s) => s.trim().replace(/^"|"$/g, ''))
            .filter((s) => s.length > 0);
        }

        return value.length ? [value] : [];
      }
      // Scalar -> single-element array
      return value == null ? [] : [String(value)];
    }
    return value.map((v) => (v == null ? null : String(v)));
  }

  return value;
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

const BASE_FIELDS = [
  'name', 'description', 'scope', 'is_active',
  'slot_schema', 'tool_payload_map', 'examples', 'metadata', 'next_intents',
];

function buildInsertFields(body) {
  const id = body.id || newId();
  const now = nowMs();
  const fields = {
    id,
    name: body.name,
    description: body.description ?? null,
    scope: body.scope ?? 'general',
    is_active: body.is_active === false ? false : true,
    slot_schema: toDbValue('slot_schema', body.slot_schema ?? {}),
    tool_payload_map: toDbValue('tool_payload_map', body.tool_payload_map ?? {}),
    examples: toDbValue('examples', body.examples ?? []),
    metadata: toDbValue('metadata', body.metadata ?? {}),
    next_intents: toDbValue('next_intents', body.next_intents ?? []),
    created_at: now,
    updated_at: now,
    deleted_at: null,
  };
  for (const key of WRITABLE_FIELDS) {
    if (BASE_FIELDS.includes(key)) continue;
    if (body[key] !== undefined) fields[key] = key === 'confirmation_required'
      ? body[key] === true || body[key] === 'true'
      : toDbValue(key, body[key]);
  }
  return fields;
}

function buildUpdateFields(body) {
  const updates = { updated_at: nowMs() };
  for (const key of WRITABLE_FIELDS) {
    if (body[key] === undefined) continue;
    updates[key] = key === 'is_active'
      ? body.is_active !== false
      : key === 'confirmation_required'
      ? body.confirmation_required === true || body.confirmation_required === 'true'
      : toDbValue(key, body[key]);
  }
  return updates;
}

// Postgres-native placeholder builder: $1, $2, ...
const pgPlaceholders = (n) =>
  Array.from({ length: n }, (_, i) => `$${i + 1}`).join(', ');

function validatePayload(body) {
  if (!body || typeof body !== 'object') {
    return 'Request body must be a JSON object';
  }
  if (!body.name || typeof body.name !== 'string' || !body.name.trim()) {
    return 'Field "name" is required and must be a non-empty string';
  }
  return replyTemplateError(body);
}

/** Answer templates take plain placeholders only (CONTEXT.md, docs/studio-v2-design.md §10). */
function replyTemplateError(body) {
  let meta = body?.metadata;
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch { return null; }
  }
  return meta && typeof meta === 'object' ? templateSyntaxError(meta.reply_template) : null;
}

/* ── GET /intents ────────────────────────────────────────── */
intentsRouter.get('/intents', async (req, res) => {
  try {
    const includeDeleted = String(req.query.include_deleted) === 'true';
    const onlyDeleted    = String(req.query.only_deleted) === 'true';
    const active         = req.query.active;
    const scope          = req.query.scope;
    const limit          = Math.min(parseInt(req.query.limit, 10) || 100, 1000);
    const offset         = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    const where = [];
    const params = [];

    if (!includeDeleted && !onlyDeleted) {
      where.push('deleted_at IS NULL');
    } else if (onlyDeleted) {
      where.push('deleted_at IS NOT NULL');
    }

    if (active === 'false') where.push('is_active = FALSE');
    else if (active === 'true') where.push('is_active = TRUE');

    if (scope && scope !== 'default') {
      params.push(scope);
      where.push(`scope = $${params.length}`);
    }

    params.push(limit);
    const limitIdx = params.length;
    params.push(offset);
    const offsetIdx = params.length;

    const sql = `
      SELECT *
      FROM ${TABLE}
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY updated_at DESC
      LIMIT $${limitIdx} OFFSET $${offsetIdx}
    `;

    const rows = (await q(sql, params)).map(fromDbRow);

    return sendJson(res, 200, {
      status: 'ok',
      message: `Fetched ${rows.length} intent(s)`,
      data: rows,
      meta: { scope: scope || null, includeDeleted, onlyDeleted, active, limit, offset },
    });
  } catch (err) {
    console.error('[intents] GET /intents failed', err);
    return sendError(res, 500, err.message || 'Failed to list intents');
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
        const validationError = validatePayload(item);
        if (validationError) {
          throw Object.assign(new Error(validationError), { code: 'VALIDATION' });
        }

        // Match by id, else by name: seed files (data/intents.json) carry no ids, and
        // names are unique per tenant (uniq_ai_intents_tenant_name; RLS scopes the lookup).
        const existing = item.id
          ? await one(`SELECT id FROM ${TABLE} WHERE id = $1`, [item.id])
          : (item.name
            ? await one(`SELECT id FROM ${TABLE} WHERE name = $1 AND deleted_at IS NULL LIMIT 1`, [item.name])
            : null);
        if (existing && !item.id) item.id = existing.id;

        if (existing && mode === 'insert') {
          results.skipped += 1;
          results.errors.push({ index: i, id: item.id, message: 'Already exists (skipped)' });
          continue;
        }

        if (existing && mode === 'upsert') {
          const updates = buildUpdateFields(item);
          const cols = Object.keys(updates);
          const setClause = cols.map((c, idx) => `${c} = $${idx + 1}`).join(', ');
          const values = [...cols.map((c) => updates[c]), item.id];
          await q(
            `UPDATE ${TABLE} SET ${setClause} WHERE id = $${cols.length + 1}`,
            values,
          );
          results.updated += 1;
          results.ids.push(item.id);
          continue;
        }

        const fields = buildInsertFields(item);
        const cols = Object.keys(fields);
        const values = cols.map((c) => fields[c]);
        await q(
          `INSERT INTO ${TABLE} (${cols.join(', ')}) VALUES (${pgPlaceholders(cols.length)})`,
          values,
        );
        results.inserted += 1;
        results.ids.push(fields.id);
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
    const row = await one(`SELECT * FROM ${TABLE} WHERE id = $1`, [id]);

    if (!row) {
      return sendError(res, 404, `Intent ${id} not found`, { id });
    }

    return sendJson(res, 200, {
      status: 'ok',
      message: `Fetched intent ${id}`,
      data: fromDbRow(row),
    });
  } catch (err) {
    console.error('[intents] GET /intents/:id failed', err);
    return sendError(res, 500, err.message || 'Failed to fetch intent', { id: req.params.id });
  }
});

/* ── POST /intents ───────────────────────────────────────── */
intentsRouter.post('/intents', async (req, res) => {
  try {
    const body = req.body || {};

    const validationError = validatePayload(body);
    if (validationError) {
      return sendError(res, 400, validationError, { code: 'VALIDATION' });
    }

    const fields = buildInsertFields(body);
    const id = fields.id;

    const cols = Object.keys(fields);
    const values = cols.map((c) => fields[c]);

    await q(
      `INSERT INTO ${TABLE} (${cols.join(', ')}) VALUES (${pgPlaceholders(cols.length)})`,
      values,
    );

    const created = await one(`SELECT * FROM ${TABLE} WHERE id = $1`, [id]);
    log('intents.create', { id, name: fields.name, scope: fields.scope });

    return sendJson(res, 201, {
      status: 'ok',
      message: `Created intent ${id}`,
      data: fromDbRow(created),
    });
  } catch (err) {
    if (err.code === '23505') { // unique_violation
      return sendError(res, 409, 'Intent with this id already exists', { code: err.code });
    }
    console.error('[intents] POST /intents failed', err);
    return sendError(res, 500, err.message || 'Failed to create intent');
  }
});

/* ── PUT/PATCH /intents/:id ──────────────────────────────── */
async function updateIntent(req, res) {
  try {
    const { id } = req.params;
    const body = req.body || {};

    const templateError = replyTemplateError(body);
    if (templateError) {
      return sendError(res, 400, templateError, { code: 'VALIDATION' });
    }

    const updates = buildUpdateFields(body);
    if (Object.keys(updates).length === 1) { // only updated_at
      return sendError(res, 400, 'No writable fields provided', {
        allowed: WRITABLE_FIELDS,
      });
    }

    const cols = Object.keys(updates);
    const setClause = cols.map((c, idx) => `${c} = $${idx + 1}`).join(', ');
    const values = [...cols.map((c) => updates[c]), id];
    const updated = await tx(async (client) => {
      const { rows: [existing] } = await client.query(
        `SELECT * FROM ${TABLE} WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id]);
      if (!existing) return null;
      // Keep the snapshot and the edit together, including when editors save concurrently.
      await client.query(
        `INSERT INTO ai_intent_versions (id, intent_id, intent_name, version, snapshot, reason, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,'edit',$6,$7)`,
        [newId('iv'), existing.id, existing.name, existing.version || 1, JSON.stringify(existing),
          req.user?.username || req.user?.id || null, nowMs()],
      );
      const { rows } = await client.query(
        `UPDATE ${TABLE} SET ${setClause}, version = COALESCE(version, 1) + 1 WHERE id = $${cols.length + 1} RETURNING *`,
        values,
      );
      return rows[0];
    });
    if (!updated) return sendError(res, 404, `Intent ${id} not found`, { id });
    await invalidateTenant(currentTenant()).catch(() => {});
    log('intents.update', { id, fields: Object.keys(updates) });

    return sendJson(res, 200, {
      status: 'ok',
      message: `Updated intent ${id}`,
      data: fromDbRow(updated),
    });
  } catch (err) {
    console.error('[intents] PUT /intents/:id failed', err);
    return sendError(res, 500, err.message || 'Failed to update intent', { id: req.params.id });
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
