// src/intents/intent.js
// The Intent module: one interface for a whole Intent.
//
// An Intent is its ai_intents row plus the phrasings that teach it (ai_training) and its
// Procedure (ai_procedures + steps). Callers read and write the whole thing here; nothing else
// should assemble an Intent from the tables.
//
//   loadIntent(nameOrId)            one Intent with its phrasings, examples and Procedure
//   listIntents(filter)             many, in one round of queries
//   intentRows({ statuses })        the bare rows the agent reads every Turn (cached)
//   saveIntent(input, opts)         create or change one Intent as a new version
//   versions(name) / restore(name, versionId)
//   exportBundle(names) / importBundle(bundle, { dryRun })
//
// Rules kept here:
//   - status (draft, active, retired) is the only switch; is_active follows it (m019 trigger).
//   - phrasings live in ai_training only. The older ai_intents.examples column is read as a
//     fallback (lines not trained yet) and is emptied on the next save, which trains them.
//   - every save snapshots the row, its phrasings and its active Procedure, so a restore puts
//     all three back together.
//   - renaming an Intent renames its phrasings, Procedures and the next-Intent links to it.
//   - the Procedure is the Intent's tool plan: metadata.tool_sequence / tool_plan are refused.
import { canonicalArgMap } from '../session/slots.js';
import { q, one, tx, newId, nowMs, currentTenant } from '../db.js';
import { cached, invalidateTenant } from '../runtime/cache.js';
import { createMemory, activateProcedure, createProcedure, procedureRecord, Procedure } from '../memory/store.js';
import { templateSyntaxError } from '../langchain/responsePlan.js';
import { languageOf } from './seedStore.js';

export const BUNDLE_FORMAT = 'alayon.intent-bundle';
export const BUNDLE_VERSION = 1;
export const STATUSES = ['draft', 'active', 'retired'];
export const INTENT_NAME = /^[a-z][a-z0-9_]{1,63}$/;
const MAX_PHRASINGS = 200;

/** The columns an Intent's row carries that a caller may set. */
export const FIELDS = [
  'name', 'description', 'scope', 'priority', 'status',
  'slot_schema', 'tool_name', 'tool_payload_map', 'requires_tool',
  'response_template', 'confirmation_required', 'confirmation_template',
  'flow_mode', 'is_terminal', 'next_intents', 'exit_prompt', 'fallback_intent', 'fallback_message',
  'model_name', 'system_prompt', 'temperature', 'confidence_threshold', 'metadata',
];
const JSON_FIELDS = new Set(['slot_schema', 'tool_payload_map', 'metadata']);
const DEFAULTS = {
  scope: 'general', description: null, priority: 0, status: 'active', slot_schema: [], tool_name: null,
  tool_payload_map: {}, requires_tool: false, response_template: null, confirmation_required: false,
  confirmation_template: null, flow_mode: 'guided', is_terminal: false, next_intents: [], exit_prompt: null,
  fallback_intent: null, fallback_message: null, model_name: null, system_prompt: '', temperature: 0.15,
  confidence_threshold: null, metadata: {},
};
// What a restore puts back from a snapshot (everything but identity and the version counter).
const RESTORE_COLS = [...FIELDS, 'deleted_at', 'provenance'];

export class IntentError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; Object.assign(this, extra); }
}

/* ── Reading ──────────────────────────────────────────────────────────── */

const asJson = (v, fallback) => {
  if (v == null) return fallback;
  if (typeof v === 'string') { try { return JSON.parse(v); } catch { return fallback; } }
  return v;
};
const textOf = (e) => (typeof e === 'string' ? e : String(e?.text ?? e?.user_text ?? '')).trim();

/** Customer messages that teach an Intent: phrasings, and the example lines an approval trained. */
const PHRASING_ROWS = `memory_type = 'phrasing' OR (memory_type IS NULL AND kind IN ('example','promoted') AND response_text IS NULL)`;

async function trainingFor(names) {
  if (!names.length) return { phrasings: new Map(), examples: new Map() };
  const rows = await q(
    `SELECT id, COALESCE(current_intent, intent) AS intent, user_text, response_text, dialect, memory_type,
            (${PHRASING_ROWS}) AS is_phrasing
       FROM ai_training
      WHERE deleted_at IS NULL AND is_active AND COALESCE(current_intent, intent) = ANY($1::text[])
        AND metadata->>'awaiting_check' IS NULL
      ORDER BY created_at`, [names]);
  const phrasings = new Map();
  const examples = new Map();
  for (const r of rows) {
    if (r.is_phrasing) {
      if (!phrasings.has(r.intent)) phrasings.set(r.intent, []);
      phrasings.get(r.intent).push({ id: r.id, text: r.user_text });
    } else if (r.memory_type === 'example') {
      if (!examples.has(r.intent)) examples.set(r.intent, []);
      examples.get(r.intent).push({ customer: r.user_text, reply: r.response_text, language: r.dialect || 'any' });
    }
  }
  return { phrasings, examples };
}

async function proceduresFor(names) {
  if (!names.length) return new Map();
  // The active Procedure, else the newest draft: what the Intent will run once it goes live.
  const rows = await q(
    `SELECT DISTINCT ON (intent_name) * FROM ai_procedures
      WHERE deleted_at IS NULL AND status IN ('active','draft') AND intent_name = ANY($1::text[])
      ORDER BY intent_name, (status = 'active') DESC, version DESC`, [names]);
  if (!rows.length) return new Map();
  const steps = await q(`SELECT * FROM ai_procedure_steps WHERE procedure_id = ANY($1::text[]) ORDER BY procedure_id, step_no`,
    [rows.map((r) => r.id)]);
  return new Map(rows.map((p) => [p.intent_name, procedureRecord(p, steps.filter((s) => s.procedure_id === p.id))]));
}

/** A row as the Intent: parsed JSON, phrasings (trained first, then untrained column lines), Procedure. */
function assemble(row, training, procedures) {
  const trained = training.phrasings.get(row.name) || [];
  const seen = new Set(trained.map((p) => p.text.toLowerCase()));
  const untrained = asJson(row.examples, []).map(textOf).filter((t) => t && !seen.has(t.toLowerCase()));
  const phrasings = [...trained.map((p) => p.text), ...untrained];
  const { examples: _column, tenant_id: _tenant, ...rest } = row;
  return {
    ...rest,
    slot_schema: asJson(row.slot_schema, []),
    tool_payload_map: asJson(row.tool_payload_map, {}),
    metadata: asJson(row.metadata, {}),
    next_intents: Array.isArray(row.next_intents) ? row.next_intents : [],
    version: Number(row.version || 1),
    phrasings,
    untrained_phrasings: untrained.length,
    // The Studio form edits phrasings as "Examples": the same list under its older name.
    examples: phrasings,
    reply_examples: training.examples.get(row.name) || [],
    procedure: procedures.get(row.name) || null,
  };
}

/** Many Intents with their phrasings and Procedures. */
export async function listIntents({ statuses = null, includeDeleted = false, onlyDeleted = false, scope = null, limit = 1000, offset = 0 } = {}) {
  const rows = await q(
    `SELECT * FROM ai_intents
      WHERE ($1::boolean OR deleted_at IS NULL) AND (NOT $2::boolean OR deleted_at IS NOT NULL)
        AND ($3::text[] IS NULL OR status = ANY($3::text[])) AND ($4::text IS NULL OR scope = $4)
      ORDER BY updated_at DESC LIMIT $5 OFFSET $6`,
    [includeDeleted || onlyDeleted, onlyDeleted, statuses, scope, Math.min(Number(limit) || 1000, 1000), Math.max(Number(offset) || 0, 0)]);
  const names = [...new Set(rows.map((r) => r.name))];
  const [training, procedures] = await Promise.all([trainingFor(names), proceduresFor(names)]);
  return rows.map((r) => assemble(r, training, procedures));
}

/** One Intent by id or name (the live one when several share a name across deletions). */
export async function loadIntent(nameOrId, { includeDeleted = false } = {}) {
  const row = await one(
    `SELECT * FROM ai_intents WHERE (id = $1 OR name = $1) AND ($2::boolean OR deleted_at IS NULL)
      ORDER BY (deleted_at IS NULL) DESC, (status = 'active') DESC, version DESC LIMIT 1`, [nameOrId, includeDeleted]);
  if (!row) return null;
  const [training, procedures] = await Promise.all([trainingFor([row.name]), proceduresFor([row.name])]);
  return assemble(row, training, procedures);
}

/** The rows the agent reads every Turn: by default live Intents only. Cached per Store. */
export async function intentRows({ statuses = ['active'] } = {}) {
  const key = `intents:${[...statuses].sort().join(',')}`;
  return cached(currentTenant(), key, 30, () => q(
    `SELECT * FROM ai_intents WHERE deleted_at IS NULL AND status = ANY($1::text[]) ORDER BY priority DESC, name ASC`,
    [statuses]));
}

/* ── Writing ──────────────────────────────────────────────────────────── */

/** What is wrong with an Intent before it is saved, or null. Pure. */
export function intentProblem(intent) {
  if (!intent || typeof intent !== 'object') return 'an Intent is an object';
  if (!INTENT_NAME.test(String(intent.name || ''))) return 'the name is lower_snake_case, 2 to 64 characters, starting with a letter';
  if (intent.status != null && !STATUSES.includes(intent.status)) return `status is one of ${STATUSES.join(', ')}`;
  const meta = asJson(intent.metadata, {});
  if (meta && (meta.tool_sequence || meta.tool_plan)) {
    return 'tool steps belong in the Intent\'s Procedure: move metadata.tool_sequence into Procedure steps';
  }
  const tpl = templateSyntaxError(meta?.reply_template);
  if (tpl) return tpl;
  for (const n of intent.next_intents || []) if (!INTENT_NAME.test(String(n))) return `next Intent "${n}" is not an Intent name`;
  return null;
}

function rowValues(intent) {
  return FIELDS.map((f) => {
    const v = intent[f] === undefined ? DEFAULTS[f] : intent[f];
    if (JSON_FIELDS.has(f)) return JSON.stringify(v ?? DEFAULTS[f]);
    if (f === 'next_intents') return Array.isArray(v) ? v.map(String) : [];
    if (f === 'confirmation_required' || f === 'requires_tool' || f === 'is_terminal') return v === true || v === 'true';
    return v ?? DEFAULTS[f];
  });
}

/** The phrasings asked for, de-duplicated, trimmed, capped. `examples` is the older name. */
function phrasingsOf(input, current) {
  const raw = input.phrasings ?? input.examples;
  if (raw === undefined) return current;
  const list = (Array.isArray(raw) ? raw : asJson(raw, [])).map(textOf).filter(Boolean);
  const seen = new Set();
  return list.filter((t) => { const k = t.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, MAX_PHRASINGS);
}

/**
 * Create or change one Intent as a new version.
 *
 * @param {object} input  Intent fields (any of FIELDS), plus `id` to change an existing Intent,
 *                        `phrasings` (or `examples`), `procedure` ({ goal, preconditions, steps }),
 *                        and the older `is_active` (true → active, false → retired).
 * @param {object} o
 * @param {string} [o.by]        who saves it
 * @param {string} [o.reason]    why, kept on the version ('edit', 'create', 'import', ...)
 * @param {boolean} [o.embed]    embed new phrasings now (default true)
 * @returns the saved Intent (loadIntent shape)
 * @throws IntentError 400 (invalid), 404 (no such id), 409 (name taken)
 */
export async function saveIntent(input, { by = null, reason = null, embed = true, provenance = null } = {}) {
  const t = nowMs();
  const existing = input.id ? await loadIntent(input.id) : null;
  if (input.id && !existing) throw new IntentError(404, `Intent ${input.id} not found`);

  const patch = {};
  for (const f of FIELDS) if (input[f] !== undefined) patch[f] = input[f];
  if (patch.status === undefined && input.is_active !== undefined) {
    // The older on/off switch. A form that re-sends the switch unchanged (a draft is "off") keeps
    // the status as it is; only a real flip moves it.
    const on = !(input.is_active === false || input.is_active === 'false');
    if (!existing || on !== Boolean(existing.is_active)) patch.status = on ? 'active' : 'retired';
  }
  if (typeof patch.slot_schema === 'string') patch.slot_schema = asJson(patch.slot_schema, []);
  if (typeof patch.tool_payload_map === 'string') patch.tool_payload_map = asJson(patch.tool_payload_map, {});
  if (typeof patch.metadata === 'string') patch.metadata = asJson(patch.metadata, {});
  if (patch.next_intents !== undefined && !Array.isArray(patch.next_intents)) patch.next_intents = asJson(patch.next_intents, []);
  const base = existing ? Object.fromEntries(FIELDS.map((f) => [f, existing[f]])) : { ...DEFAULTS };
  const next = { ...base, ...patch };
  if (typeof next.name === 'string') next.name = next.name.trim();
  // Arguments in the one syntax ({{slots.x}}): a bare slot name, or a map written the other way round, is moved over.
  next.tool_payload_map = canonicalArgMap(asJson(next.tool_payload_map, {}) || {},
    (Array.isArray(next.slot_schema) ? next.slot_schema : asJson(next.slot_schema, []) || []).map((s) => (typeof s === 'string' ? s : s?.name)).filter(Boolean));
  if (!next.system_prompt) next.system_prompt = next.description || '';
  const problem = intentProblem(next);
  if (problem) throw new IntentError(400, problem);

  let procedure = null;
  if (input.procedure) {
    const parsed = Procedure.safeParse({ ...input.procedure, intent: next.name });
    if (!parsed.success) throw new IntentError(400, `procedure: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
    procedure = parsed.data;
  }
  const phrasings = phrasingsOf(input, existing?.phrasings || []);

  let id;
  try {
    id = await tx(async (c) => {
      if (existing) {
        const { rows: [locked] } = await c.query(`SELECT * FROM ai_intents WHERE id = $1 FOR UPDATE`, [existing.id]);
        await snapshot(c, locked, existing, reason || 'edit', by, t);
        const sets = FIELDS.map((f, i) => `${f} = $${i + 2}${JSON_FIELDS.has(f) ? '::jsonb' : ''}`).join(', ');
        await c.query(
          `UPDATE ai_intents SET ${sets}, examples = '[]'::jsonb, version = COALESCE(version, 1) + 1, updated_at = $${FIELDS.length + 2}
            ${provenance ? `, provenance = $${FIELDS.length + 3}::jsonb` : ''} WHERE id = $1`,
          [existing.id, ...rowValues(next), t, ...(provenance ? [JSON.stringify(provenance)] : [])]);
        if (existing.name !== next.name) await rename(c, existing.name, next.name, t);
        return existing.id;
      }
      const newIntentId = newId('int');
      await c.query(
        `INSERT INTO ai_intents (id, ${FIELDS.join(', ')}, examples, version, provenance, created_at, updated_at)
         VALUES ($1, ${FIELDS.map((f, i) => `$${i + 2}${JSON_FIELDS.has(f) ? '::jsonb' : ''}`).join(', ')}, '[]'::jsonb, 1,
                 $${FIELDS.length + 2}::jsonb, $${FIELDS.length + 3}, $${FIELDS.length + 3})`,
        [newIntentId, ...rowValues(next), JSON.stringify(provenance || { source: reason || 'studio', by, at: t }), t]);
      return newIntentId;
    });
  } catch (e) {
    if (e.code === '23505') throw new IntentError(409, `an Intent named ${next.name} already exists`);
    throw e;
  }

  await syncPhrasings(next.name, phrasings, { by, embed });
  if (procedure) {
    const saved = await createProcedure(procedure, { by, provenance: { source: reason || 'studio', intent_id: id } });
    if (next.status === 'active' && saved?.id) await activateProcedure(saved.id);
  } else if (next.status === 'active' && existing && existing.status !== 'active' && existing.procedure?.status === 'draft') {
    // A draft Intent going live takes its draft Procedure live with it.
    await activateProcedure(existing.procedure.id);
  }
  await invalidateTenant(currentTenant()).catch(() => {});
  return loadIntent(id);
}

/** Keep the version before a change: the row, its phrasings and its active Procedure. */
async function snapshot(c, row, intent, reason, by, t) {
  const activeProc = intent.procedure?.status === 'active' ? intent.procedure.id : null;
  await c.query(
    `INSERT INTO ai_intent_versions (id, intent_id, intent_name, version, snapshot, reason, created_by, created_at)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8)`,
    [newId('iv'), row.id, row.name, row.version || 1,
      JSON.stringify({ ...row, phrasings: intent.phrasings, procedure_id: activeProc }), reason, by, t]);
}

/** Move what is keyed by an Intent's name to its new name. */
async function rename(c, from, to, t) {
  await c.query(`UPDATE ai_training SET intent = CASE WHEN intent = $1 THEN $2 ELSE intent END,
                        current_intent = CASE WHEN current_intent = $1 THEN $2 ELSE current_intent END, updated_at = $3
                  WHERE intent = $1 OR current_intent = $1`, [from, to, t]);
  await c.query(`UPDATE ai_procedures SET intent_name = $2, updated_at = $3 WHERE intent_name = $1`, [from, to, t]);
  await c.query(`UPDATE ai_intents SET next_intents = array_replace(next_intents, $1, $2) WHERE $1 = ANY(next_intents)`, [from, to]);
  await c.query(`UPDATE ai_intents SET fallback_intent = $2 WHERE fallback_intent = $1`, [from, to]);
}

/** Make the Intent's active phrasings exactly `wanted`: train new lines, switch removed ones off. */
async function syncPhrasings(name, wanted, { by, embed }) {
  const current = await q(
    `SELECT id, user_text FROM ai_training
      WHERE deleted_at IS NULL AND is_active AND COALESCE(current_intent, intent) = $1 AND (${PHRASING_ROWS})`, [name]);
  const want = new Map(wanted.map((t) => [t.toLowerCase(), t]));
  const have = new Set(current.map((r) => String(r.user_text || '').toLowerCase()));
  const off = current.filter((r) => !want.has(String(r.user_text || '').toLowerCase())).map((r) => r.id);
  if (off.length) await q(`UPDATE ai_training SET is_active = FALSE, updated_at = $2 WHERE id = ANY($1::text[])`, [off, nowMs()]);
  for (const [key, text] of want) {
    if (have.has(key)) continue;
    // eslint-disable-next-line no-await-in-loop
    await createMemory('phrasing', { intent: name, text: text.slice(0, 400), language: languageOf(text), prev_intent: null }, { by, embed });
  }
}

/* ── Versions ─────────────────────────────────────────────────────────── */

export async function versions(name) {
  return q(`SELECT id, intent_id, intent_name, version, reason, created_by, created_at, snapshot
              FROM ai_intent_versions WHERE intent_name = $1 ORDER BY created_at DESC LIMIT 50`, [name]);
}

/**
 * Put an Intent back to a saved version: its row, and (for versions saved by this module) its
 * phrasings and active Procedure. The current state is kept as a version first, so a restore can
 * itself be undone. A snapshot of "before it existed" retires the Intent.
 */
export async function restore(name, versionId, { by = null, embed = true } = {}) {
  const target = await one(`SELECT * FROM ai_intent_versions WHERE id = $1 AND intent_name = $2`, [versionId, name]);
  if (!target) throw new IntentError(404, 'version not found');
  const current = await loadIntent(target.intent_id, { includeDeleted: true });
  if (!current) throw new IntentError(404, 'intent not found');
  const t = nowMs();
  const snap = asJson(target.snapshot, {}) || {};
  const nextVersion = (current.version || 0) + 1;
  await tx(async (c) => {
    const { rows: [row] } = await c.query(`SELECT * FROM ai_intents WHERE id = $1 FOR UPDATE`, [current.id]);
    await snapshot(c, row, current, 'restore', by, t);
    if (!snap.id) {
      await c.query(`UPDATE ai_intents SET status = 'retired', version = $2, updated_at = $3 WHERE id = $1`, [current.id, nextVersion, t]);
      return;
    }
    const sets = RESTORE_COLS.map((col) => `${col} = r.${col}`).join(', ');
    await c.query(
      `UPDATE ai_intents i SET ${sets}, examples = '[]'::jsonb, version = $2, updated_at = $3
         FROM jsonb_populate_record(NULL::ai_intents, $1::jsonb) r WHERE i.id = $4`,
      [JSON.stringify({ ...snap, status: snap.status || (snap.is_active === false ? 'retired' : 'active') }), nextVersion, t, current.id]);
    if (snap.name && snap.name !== row.name) await rename(c, row.name, snap.name, t);
  });
  if (snap.id) {
    // Only versions saved by this module carry phrasings. Older snapshots hold the row's examples
    // column, which was never the full list, so their phrasings are left as they are.
    if (Array.isArray(snap.phrasings)) await syncPhrasings(snap.name || name, snap.phrasings, { by, embed });
    if (snap.procedure_id) await activateProcedure(snap.procedure_id).catch(() => null);
  }
  await invalidateTenant(currentTenant()).catch(() => {});
  return { ok: true, status: 200, intent: name, restored_from: target.version, version: nextVersion, retired: !snap.id };
}

/* ── Export and import ────────────────────────────────────────────────── */

const EXPORT_FIELDS = FIELDS.filter((f) => f !== 'status');

/** What an Intent is, without what belongs to one Store (ids, versions, timestamps). Pure. */
export function portableIntent(intent) {
  const out = Object.fromEntries(EXPORT_FIELDS.map((f) => [f, intent[f] ?? DEFAULTS[f]]));
  out.phrasings = intent.phrasings || [];
  out.reply_examples = intent.reply_examples || [];
  out.procedure = intent.procedure
    ? { goal: intent.procedure.goal, preconditions: intent.procedure.preconditions || [], steps: (intent.procedure.steps || []).map(({ no: _n, ...s }) => s) }
    : null;
  return out;
}

/** The tools an Intent uses: its own tool and every Procedure tool step. Pure. */
export function toolsUsed(intent) {
  const names = new Set();
  if (intent.tool_name) names.add(intent.tool_name);
  for (const s of intent.procedure?.steps || []) if (s.tool) names.add(s.tool);
  return [...names];
}

/**
 * A versioned file with the named Intents (all, when `names` is empty) and the tools they use,
 * each as its definition in the tool file format (tools/definition.js), never its secret.
 * A default tool is marked source: default (the importing Store has its own copy of those).
 */
export async function exportBundle(names = []) {
  const all = await listIntents({ statuses: ['active', 'draft'] });
  const wanted = names.length ? all.filter((i) => names.includes(i.name)) : all;
  const toolNames = [...new Set(wanted.flatMap(toolsUsed))];
  const { exportTools } = await import('../tools/catalog.js');
  const { shippedDefinition } = await import('../tools/defaults.js');
  const defs = toolNames.length ? (await exportTools(toolNames).catch(() => ({ tools: [] }))).tools : [];
  const byName = new Map(defs.map((d) => [d.name, d]));
  return {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    exported_at: new Date().toISOString(),
    intents: wanted.map(portableIntent),
    tools: toolNames.map((n) => (byName.has(n)
      ? { ...byName.get(n), source: shippedDefinition(n) ? 'default' : 'custom' }
      : { name: n, source: 'missing' })),
  };
}

/**
 * Read a bundle into this Store. Imported Intents arrive as drafts, so nothing goes live by import.
 * With dryRun (the default) nothing is written: the preview says what would happen to each Intent.
 *
 * @param {object} bundle
 * @param {object} o
 * @param {boolean} [o.dryRun=true]
 * @param {(name:string)=>boolean} [o.toolExists]  whether this Store has a tool by that name
 * @returns {{ ok, dry_run, intents: {name, action:'create'|'skip', problems:string[], warnings:string[]}[], created }}
 */
export async function importBundle(bundle, { dryRun = true, by = null, embed = true, toolExists = () => true } = {}) {
  if (!bundle || bundle.format !== BUNDLE_FORMAT) throw new IntentError(400, `not an ${BUNDLE_FORMAT} file`);
  if (bundle.version !== BUNDLE_VERSION) throw new IntentError(400, `bundle version ${bundle.version} is not supported (expected ${BUNDLE_VERSION})`);
  if (!Array.isArray(bundle.intents) || !bundle.intents.length) throw new IntentError(400, 'the file has no intents');
  if (bundle.intents.length > 500) throw new IntentError(400, 'at most 500 intents per file');

  // The file's own tools (custom ones, with a definition) are read in too, as tools of this Store.
  const fileTools = (Array.isArray(bundle.tools) ? bundle.tools : []).filter((t) => t?.source === 'custom' && t.kind);
  const { importTools } = await import('../tools/catalog.js');
  const tools = fileTools.length ? await importTools({ tools: fileTools }, { dryRun, by }) : { tools: [], written: 0 };
  const coming = new Set(tools.tools.filter((t) => ['create', 'replace', 'same'].includes(t.action)).map((t) => t.name));
  const names = bundle.intents.map((i) => String(i?.name || ''));
  const taken = new Set((await q(`SELECT name FROM ai_intents WHERE deleted_at IS NULL AND name = ANY($1::text[])`, [names])).map((r) => r.name));
  const seen = new Set();
  const plan = bundle.intents.map((raw) => {
    const name = String(raw?.name || '');
    const problems = [];
    const warnings = [];
    const problem = intentProblem({ ...raw, status: 'draft' });
    if (problem) problems.push(problem);
    if (raw?.procedure && !Procedure.safeParse({ ...raw.procedure, intent: name }).success) problems.push('its procedure is not valid');
    if (taken.has(name)) problems.push('an Intent with this name already exists in this Store');
    if (seen.has(name)) problems.push('the file has this name twice');
    seen.add(name);
    for (const tool of toolsUsed(raw || {})) if (!toolExists(tool) && !coming.has(tool)) warnings.push(`tool ${tool} is not available in this Store`);
    for (const n of raw?.next_intents || []) if (!names.includes(n) && !taken.has(n)) warnings.push(`next Intent ${n} is not in this Store or the file`);
    return { name, action: problems.length ? 'skip' : 'create', problems, warnings, raw };
  });

  let created = 0;
  if (!dryRun) {
    for (const p of plan.filter((x) => x.action === 'create')) {
      const { reply_examples: _ignored, ...fields } = p.raw;
      // eslint-disable-next-line no-await-in-loop
      await saveIntent({ ...fields, status: 'draft' }, { by, reason: 'import', embed, provenance: { source: 'import', by, at: nowMs() } });
      created += 1;
    }
  }
  return { ok: true, dry_run: dryRun, created, intents: plan.map(({ raw: _r, ...rest }) => rest), tools: tools.tools, tools_written: tools.written };
}
