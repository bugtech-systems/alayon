// src/memory/store.js
// Reads and writes the agent's typed memory. Knowledge, examples and phrasings are
// rows of ai_training (memory_type + typed content, with the older columns kept in
// step so retrieval keeps working); procedures are ai_procedures + ai_procedure_steps.
// Every call runs inside the caller's tenant (RLS), so nothing here takes a tenant id.
import { q, one, tx, newId, nowMs, currentTenant } from '../db.js';
import { invalidateTenant } from '../runtime/cache.js';
import { log } from '../logger.js';
import { Procedure, SCHEMAS } from './schemas.js';

/** memory_type → the ai_training kind retrieval reads it as. */
export const KIND_FOR = { knowledge: 'knowledge', example: 'example', phrasing: 'promoted' };
const KNOWLEDGE_KINDS = ['knowledge', 'rag', 'faq'];

/**
 * The ai_training columns for a validated record. Pure: tested without a database.
 * `content` is the record itself; the other columns are what retrieval and older
 * Studio screens read.
 */
export function rowFor(type, rec) {
  switch (type) {
    case 'knowledge': return {
      kind: 'knowledge', scope: rec.scope || 'general', intent: rec.intents[0] || null,
      current_intent: rec.intents[0] || null, prev_intent: null, next_intent: null,
      dialect: 'any', user_text: rec.fact, response_text: null,
      context_text: null, source: rec.source === 'pos' ? 'pos' : 'manual', quality: 1,
      metadata: { subject: rec.subject, intents: rec.intents, valid_from: rec.valid_from, valid_until: rec.valid_until,
        verified_by: rec.verified_by, match: { prev: { mode: 'any' }, current: { mode: rec.intents.length ? 'exact' : 'any' }, next: { mode: 'any' } } },
    };
    case 'example': return {
      kind: 'example', scope: null, intent: rec.intent, current_intent: rec.intent, prev_intent: null, next_intent: null,
      dialect: rec.language, user_text: rec.customer, response_text: rec.reply, context_text: null,
      source: 'manual', quality: rec.quality,
      metadata: { stage: rec.stage, template: rec.template, tone: rec.tone,
        match: { prev: { mode: 'any' }, current: { mode: 'exact' }, next: { mode: 'any' } } },
    };
    case 'phrasing': return {
      kind: 'promoted', scope: null, intent: rec.intent, current_intent: rec.intent, prev_intent: rec.prev_intent,
      next_intent: null, dialect: rec.language, user_text: rec.text, response_text: null, context_text: null,
      source: 'manual', quality: 1,
      metadata: { match: { prev: { mode: rec.prev_intent ? 'exact' : 'any' }, current: { mode: 'exact' }, next: { mode: 'any' } } },
    };
    default: throw new Error(`unknown memory type ${type}`);
  }
}

/** The typed record for a stored row (content when present, else read from the older columns). */
export function recordFor(row) {
  const c = row.content && Object.keys(row.content).length ? row.content : null;
  const base = {
    id: row.id, memory_type: row.memory_type, is_active: row.is_active !== false,
    needs_review: row.metadata?.needs_review === true,
    embedded: row.has_embedding ?? null,
    created_at: Number(row.created_at), updated_at: Number(row.updated_at),
  };
  if (c) return { ...base, ...c };
  if (row.memory_type === 'knowledge') return { ...base, subject: row.context_text || row.intent || row.scope, fact: row.user_text, scope: row.scope, intents: row.intent ? [row.intent] : [], source: 'manual' };
  if (row.memory_type === 'example') return { ...base, intent: row.current_intent || row.intent, stage: 'respond', language: row.dialect, customer: row.user_text, reply: row.response_text, template: null, tone: [], quality: Number(row.quality ?? 1) };
  return { ...base, intent: row.current_intent || row.intent, text: row.user_text, language: row.dialect, prev_intent: row.prev_intent };
}

async function reembed(id) {
  try {
    const { reembedRow } = await import('../langchain/retrieve.js');
    await reembedRow(id);
    return true;
  } catch (e) {
    log.warn(`[memory] embedding ${id} failed: ${e.message}`);
    await q(`UPDATE ai_training SET metadata = metadata || jsonb_build_object('embed_error', $2::text) WHERE id = $1`, [id, e.message]).catch(() => {});
    return false;
  }
}

const COLUMNS = `id, memory_type, content, kind, scope, intent, current_intent, prev_intent, dialect,
  user_text, response_text, context_text, quality, source, is_active, metadata,
  embedding IS NOT NULL AS has_embedding, created_at, updated_at`;

/** List one memory type with optional filters: intent, scope, q (text), needs_review, active. */
export async function listMemory(type, { intent = null, scope = null, text = null, needsReview = null, active = null, limit = 200, offset = 0 } = {}) {
  const typeFilter = type === 'knowledge'
    ? `(memory_type = 'knowledge' OR (memory_type IS NULL AND kind = ANY($1::text[])))`
    : `memory_type = $1::text`;
  const rows = await q(
    `SELECT ${COLUMNS}, count(*) OVER () AS total
       FROM ai_training
      WHERE deleted_at IS NULL AND ${typeFilter}
        AND ($2::text IS NULL OR intent = $2 OR current_intent = $2 OR content->'intents' ? $2)
        AND ($3::text IS NULL OR scope = $3)
        AND ($4::text IS NULL OR user_text ILIKE '%' || $4 || '%' OR response_text ILIKE '%' || $4 || '%' OR context_text ILIKE '%' || $4 || '%')
        AND ($5::boolean IS NULL OR (COALESCE((metadata->>'needs_review')::boolean, false) = $5))
        AND ($6::boolean IS NULL OR is_active = $6)
      ORDER BY updated_at DESC
      LIMIT $7 OFFSET $8`,
    [type === 'knowledge' ? KNOWLEDGE_KINDS : type, intent, scope, text, needsReview, active,
      Math.min(Math.max(1, Number(limit) || 200), 1000), Math.max(0, Number(offset) || 0)],
  );
  return { total: Number(rows[0]?.total || 0), rows: rows.map(recordFor) };
}

export async function getMemory(type, id) {
  const row = await one(`SELECT ${COLUMNS} FROM ai_training WHERE id = $1 AND deleted_at IS NULL`, [id]);
  if (!row) return null;
  if (row.memory_type && row.memory_type !== type) return null;
  return recordFor(row);
}

/** Create one record (already validated). Returns the stored record. */
export async function createMemory(type, rec, { by = null, embed = true } = {}) {
  const r = rowFor(type, rec);
  const id = newId(type === 'knowledge' ? 'kn' : type === 'example' ? 'ex' : 'ph');
  const t = nowMs();
  await q(
    `INSERT INTO ai_training (id, memory_type, content, kind, scope, intent, current_intent, prev_intent, next_intent, dialect,
                              user_text, response_text, context_text, source, quality, is_active, metadata, created_at, updated_at)
     VALUES ($1,$2,$3::jsonb,$4,COALESCE($5,'general'),$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,TRUE,$16::jsonb,$17,$17)`,
    [id, type, JSON.stringify(rec), r.kind, r.scope, r.intent, r.current_intent, r.prev_intent, r.next_intent, r.dialect,
      r.user_text, r.response_text, r.context_text, r.source, r.quality, JSON.stringify({ ...r.metadata, created_by: by }), t],
  );
  if (embed) await reembed(id);
  await invalidateTenant(currentTenant()).catch(() => {});
  return getMemory(type, id);
}

/** Replace a record's content (already validated). Null when it does not exist. */
export async function updateMemory(type, id, rec, { by = null } = {}) {
  const cur = await getMemory(type, id);
  if (!cur) return null;
  const r = rowFor(type, rec);
  await q(
    `UPDATE ai_training
        SET memory_type = $2, content = $3::jsonb, kind = $4, scope = COALESCE($5, scope), intent = $6, current_intent = $7,
            prev_intent = $8, dialect = $9, user_text = $10, response_text = $11, context_text = $12, quality = $13,
            metadata = (metadata - 'needs_review' - 'embed_error') || $14::jsonb, updated_at = $15
      WHERE id = $1`,
    [id, type, JSON.stringify(rec), r.kind, r.scope, r.intent, r.current_intent, r.prev_intent, r.dialect,
      r.user_text, r.response_text, r.context_text, r.quality, JSON.stringify({ ...r.metadata, updated_by: by }), nowMs()],
  );
  await reembed(id);
  await invalidateTenant(currentTenant()).catch(() => {});
  return getMemory(type, id);
}

export async function setMemoryActive(type, id, active) {
  const cur = await getMemory(type, id);
  if (!cur) return null;
  await q(`UPDATE ai_training SET is_active = $2, updated_at = $3 WHERE id = $1`, [id, !!active, nowMs()]);
  await invalidateTenant(currentTenant()).catch(() => {});
  return { ...cur, is_active: !!active };
}

/** Soft delete. */
export async function deleteMemory(type, id) {
  const cur = await getMemory(type, id);
  if (!cur) return false;
  await q(`UPDATE ai_training SET deleted_at = $2, is_active = FALSE, updated_at = $2 WHERE id = $1`, [id, nowMs()]);
  await invalidateTenant(currentTenant()).catch(() => {});
  return true;
}

/**
 * Validate and create many records. Every record is checked first; with any invalid
 * record nothing is written unless `partial` is set. Embeddings run after the inserts.
 */
export async function importMemory(type, records, { by = null, partial = false } = {}) {
  const schema = SCHEMAS[type];
  const checked = (Array.isArray(records) ? records : []).map((raw, index) => {
    const { id: _id, memory_type: _t, is_active: _a, needs_review: _n, embedded: _e, created_at: _c, updated_at: _u, ...rec } = raw || {};
    const r = schema.safeParse(rec);
    return r.success ? { index, ok: true, value: r.data } : { index, ok: false, issues: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) };
  });
  const invalid = checked.filter((c) => !c.ok);
  if (invalid.length && !partial) return { ok: false, created: 0, invalid };
  const created = [];
  for (const c of checked.filter((x) => x.ok)) created.push((await createMemory(type, c.value, { by, embed: false })).id);
  for (const id of created) await reembed(id);
  return { ok: true, created: created.length, ids: created, invalid };
}

/* ── Procedures ───────────────────────────────────────────── */

/** A procedure row and its steps as the typed record. Pure. */
export function procedureRecord(p, steps = []) {
  return {
    id: p.id, intent: p.intent_name, version: Number(p.version), status: p.status,
    goal: p.goal || (Array.isArray(p.backbone) && p.backbone[0]?.description) || '',
    preconditions: Array.isArray(p.preconditions) ? p.preconditions : [],
    steps: steps.map((s) => ({
      no: Number(s.step_no),
      action: s.action || null,
      slot: s.slot || null,
      when: s.when_expr || null,
      goto: s.goto_step ?? null,
      instruction: s.instruction || s.description || '',
      tool: s.tool_name || null,
      args_map: s.args_map && typeof s.args_map === 'object' ? s.args_map : {},
      requires: Array.isArray(s.prerequisites) ? s.prerequisites : [],
      on_success: s.next_on_success ?? null,
      on_failure: s.next_on_failure ?? null,
      next_intent: s.next_intent || null,
    })),
    learned_as: p.learned_as || null,
    created_by: p.created_by || null,
    created_at: Number(p.created_at), updated_at: Number(p.updated_at),
  };
}

async function saveSteps(c, procedureId, steps) {
  await c.query(`DELETE FROM ai_procedure_steps WHERE procedure_id = $1`, [procedureId]);
  for (const [i, s] of steps.entries()) {
    await c.query(
      `INSERT INTO ai_procedure_steps (id, procedure_id, step_no, description, instruction, tool_name, args_map, prerequisites,
                                       next_on_success, next_on_failure, next_intent, created_at, action, slot, when_expr, goto_step)
       VALUES ($1,$2,$3,$4,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [newId('pst'), procedureId, i + 1, s.instruction, s.tool || null, JSON.stringify(s.args_map || {}),
        JSON.stringify(s.requires || []), s.on_success ?? null, s.on_failure ?? null, s.next_intent || null, nowMs(),
        s.action || null, s.slot || null, s.when || null, s.goto ?? null]);
  }
}

export async function listProcedures({ intent = null, status = null } = {}) {
  const rows = await q(
    `SELECT p.* FROM ai_procedures p
      WHERE p.deleted_at IS NULL AND ($1::text IS NULL OR p.intent_name = $1) AND ($2::text IS NULL OR p.status = $2)
      ORDER BY p.intent_name, p.version DESC LIMIT 500`, [intent, status]);
  if (!rows.length) return [];
  const steps = await q(`SELECT * FROM ai_procedure_steps WHERE procedure_id = ANY($1::text[]) ORDER BY procedure_id, step_no`, [rows.map((r) => r.id)]);
  return rows.map((p) => procedureRecord(p, steps.filter((s) => s.procedure_id === p.id)));
}

export async function getProcedure(id) {
  const p = await one(`SELECT * FROM ai_procedures WHERE id = $1 AND deleted_at IS NULL`, [id]);
  if (!p) return null;
  const steps = await q(`SELECT * FROM ai_procedure_steps WHERE procedure_id = $1 ORDER BY step_no`, [id]);
  return procedureRecord(p, steps);
}

/** The active procedure for an intent, or null. Used by the agent every turn. */
export async function activeProcedure(intent) {
  if (!intent) return null;
  const p = await one(`SELECT * FROM ai_procedures WHERE intent_name = $1 AND status = 'active' AND deleted_at IS NULL LIMIT 1`, [intent]);
  if (!p) return null;
  const steps = await q(`SELECT * FROM ai_procedure_steps WHERE procedure_id = $1 ORDER BY step_no`, [p.id]);
  return procedureRecord(p, steps);
}

/** Create a draft (a new version of the intent's procedure). */
export async function createProcedure(rec, { by = null, provenance = { source: 'studio' }, learnedAs = null } = {}) {
  const id = newId('proc');
  const t = nowMs();
  await tx(async (c) => {
    const v = (await c.query(`SELECT COALESCE(max(version),0)+1 AS v FROM ai_procedures WHERE intent_name = $1`, [rec.intent])).rows[0].v;
    await c.query(
      `INSERT INTO ai_procedures (id, intent_name, version, status, goal, preconditions, backbone, created_by, provenance, created_at, updated_at, learned_as)
       VALUES ($1,$2,$3,'draft',$4,$5::jsonb,$6::jsonb,$7,$8::jsonb,$9,$9,$10)`,
      [id, rec.intent, v, rec.goal, JSON.stringify(rec.preconditions || []),
        JSON.stringify(rec.steps.map((s, i) => ({ milestone: i + 1, description: s.instruction }))), by, JSON.stringify(provenance), t, learnedAs]);
    await saveSteps(c, id, rec.steps);
  });
  return getProcedure(id);
}

/** Edit a draft. Active and retired versions are kept as they were: save a new draft instead. */
export async function updateProcedure(id, rec) {
  const cur = await one(`SELECT status FROM ai_procedures WHERE id = $1 AND deleted_at IS NULL`, [id]);
  if (!cur) return { status: 404 };
  if (cur.status !== 'draft') return { status: 409, error: 'only drafts can be edited; save as a new draft instead' };
  await tx(async (c) => {
    await c.query(
      `UPDATE ai_procedures SET intent_name = $2, goal = $3, preconditions = $4::jsonb, backbone = $5::jsonb, updated_at = $6 WHERE id = $1`,
      [id, rec.intent, rec.goal, JSON.stringify(rec.preconditions || []),
        JSON.stringify(rec.steps.map((s, i) => ({ milestone: i + 1, description: s.instruction }))), nowMs()]);
    await saveSteps(c, id, rec.steps);
  });
  return { status: 200, procedure: await getProcedure(id) };
}

/** Make this version the intent's active procedure; the previous active one is retired. */
export async function activateProcedure(id) {
  const p = await one(`SELECT id, intent_name, status FROM ai_procedures WHERE id = $1 AND deleted_at IS NULL`, [id]);
  if (!p) return null;
  await tx(async (c) => {
    await c.query(`UPDATE ai_procedures SET status = 'retired', updated_at = $2 WHERE intent_name = $1 AND status = 'active' AND id <> $3`, [p.intent_name, nowMs(), id]);
    await c.query(`UPDATE ai_procedures SET status = 'active', updated_at = $2 WHERE id = $1`, [id, nowMs()]);
  });
  await invalidateTenant(currentTenant()).catch(() => {});
  return getProcedure(id);
}

/** Soft-delete a draft or retired version. The active one must be replaced first. */
export async function deleteProcedure(id) {
  const p = await one(`SELECT status FROM ai_procedures WHERE id = $1 AND deleted_at IS NULL`, [id]);
  if (!p) return { status: 404 };
  if (p.status === 'active') return { status: 409, error: 'activate another version before deleting the active one' };
  await q(`UPDATE ai_procedures SET deleted_at = $2, updated_at = $2 WHERE id = $1`, [id, nowMs()]);
  return { status: 200 };
}

export { Procedure };
