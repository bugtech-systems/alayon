// src/routes/memory.js
// The agent's typed memory: procedures, knowledge, examples and phrasings.
//
//   GET    /memory/summary                         counts per type, flagged rows
//   GET    /memory/usage?ids=a,b                   replies each record shaped, their ratings, retrieval weight
//   GET    /memory/:type?intent=&scope=&q=&needs_review=&active=&limit=&offset=
//   GET    /memory/:type/export                    JSON array of records
//   POST   /memory/:type/import { records, partial? }
//   GET    /memory/:type/:id
//   POST   /memory/:type                           create
//   PUT    /memory/:type/:id                       replace
//   PATCH  /memory/:type/:id { is_active }         turn on or off
//   DELETE /memory/:type/:id                       soft delete
//   POST   /memory/procedures/:id/activate         owners and managers (auth/middleware.js)
//
// :type is procedures | knowledge | examples | phrasings. Cashiers read only; trainers,
// managers and owners write (routePolicy). Writes re-embed the record.
import { Router } from 'express';
import { z } from 'zod';
import { q } from '../db.js';
import { Procedure, SCHEMAS, issues } from '../memory/schemas.js';
import {
  listMemory, getMemory, createMemory, updateMemory, setMemoryActive, deleteMemory, importMemory,
  listProcedures, getProcedure, createProcedure, updateProcedure, activateProcedure, deleteProcedure,
} from '../memory/store.js';
import { getTool } from '../tools/index.js';
import { memoryUsage } from '../memory/usage.js';

export const memoryRouter = Router();

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
const who = (req) => req.user?.username || req.user?.id || 'unknown';
const TYPES = { knowledge: 'knowledge', examples: 'example', phrasings: 'phrasing' };
const invalid = (res, list) => res.status(400).json({ ok: false, error: 'invalid memory record', issues: list });

/** A procedure as a draft, checked against the schema and the POS tool registry. */
export function parseProcedure(body) {
  const r = Procedure.safeParse({ ...(body || {}), status: 'draft', version: undefined });
  if (!r.success) return { ok: false, issues: issues(r.error) };
  const unknown = r.data.steps
    .map((s, i) => (s.tool && !getTool(s.tool) ? { path: `steps.${i}.tool`, message: `${s.tool} is not a POS tool` } : null))
    .filter(Boolean);
  return unknown.length ? { ok: false, issues: unknown } : { ok: true, value: r.data };
}

const ListQuery = z.object({
  intent: z.string().max(64).optional(),
  scope: z.string().max(64).optional(),
  q: z.string().max(200).optional(),
  needs_review: z.enum(['true', 'false']).optional(),
  active: z.enum(['true', 'false']).optional(),
  status: z.enum(['draft', 'active', 'retired']).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});
const bool = (v) => (v === 'true' ? true : v === 'false' ? false : null);

memoryRouter.get('/memory/summary', wrap(async (_req, res) => {
  const rows = await q(
    `SELECT COALESCE(memory_type, 'unsorted') AS type, count(*)::int AS total,
            count(*) FILTER (WHERE is_active)::int AS active,
            count(*) FILTER (WHERE COALESCE((metadata->>'needs_review')::boolean, false))::int AS needs_review,
            count(*) FILTER (WHERE embedding IS NULL)::int AS not_embedded
       FROM ai_training WHERE deleted_at IS NULL GROUP BY 1`);
  const procs = await q(`SELECT status, count(*)::int AS n FROM ai_procedures WHERE deleted_at IS NULL GROUP BY status`);
  res.json({ ok: true, types: rows, procedures: Object.fromEntries(procs.map((p) => [p.status, p.n])) });
}));

memoryRouter.get('/memory/usage', wrap(async (req, res) => {
  const ids = String(req.query.ids || '').split(',').map((x) => x.trim()).filter((x) => /^[\w.-]{1,80}$/.test(x)).slice(0, 200);
  res.json({ ok: true, usage: await memoryUsage(ids) });
}));

/* ── Procedures ───────────────────────────────────────────── */

memoryRouter.get('/memory/procedures', wrap(async (req, res) => {
  const f = ListQuery.parse(req.query || {});
  res.json({ ok: true, rows: await listProcedures({ intent: f.intent || null, status: f.status || null }) });
}));
memoryRouter.get('/memory/procedures/export', wrap(async (_req, res) => {
  const rows = await listProcedures();
  res.json({ ok: true, type: 'procedures', records: rows.map(({ id: _i, created_by: _b, created_at: _c, updated_at: _u, ...r }) => r) });
}));
memoryRouter.post('/memory/procedures/import', wrap(async (req, res) => {
  const records = Array.isArray(req.body?.records) ? req.body.records : [];
  const checked = records.map((raw, index) => {
    const { id: _i, created_by: _b, created_at: _c, updated_at: _u, ...rec } = raw || {};
    return { index, ...parseProcedure(rec) };
  });
  const bad = checked.filter((c) => !c.ok);
  if (bad.length && !req.body?.partial) return res.status(400).json({ ok: false, created: 0, invalid: bad });
  const ids = [];
  for (const c of checked.filter((x) => x.ok)) ids.push((await createProcedure(c.value, { by: who(req), provenance: { source: 'import' } })).id);
  res.status(201).json({ ok: true, created: ids.length, ids, invalid: bad });
}));
memoryRouter.get('/memory/procedures/:id', wrap(async (req, res) => {
  const p = await getProcedure(req.params.id);
  if (!p) return res.status(404).json({ ok: false, error: 'not found' });
  res.json({ ok: true, procedure: p });
}));
memoryRouter.post('/memory/procedures', wrap(async (req, res) => {
  const r = parseProcedure(req.body);
  if (!r.ok) return invalid(res, r.issues);
  res.status(201).json({ ok: true, procedure: await createProcedure(r.value, { by: who(req) }) });
}));
memoryRouter.put('/memory/procedures/:id', wrap(async (req, res) => {
  const r = parseProcedure(req.body);
  if (!r.ok) return invalid(res, r.issues);
  const out = await updateProcedure(req.params.id, r.value);
  if (out.status !== 200) return res.status(out.status).json({ ok: false, error: out.error || 'not found' });
  res.json({ ok: true, procedure: out.procedure });
}));
memoryRouter.post('/memory/procedures/:id/activate', wrap(async (req, res) => {
  const p = await activateProcedure(req.params.id);
  if (!p) return res.status(404).json({ ok: false, error: 'not found' });
  res.json({ ok: true, procedure: p });
}));
memoryRouter.delete('/memory/procedures/:id', wrap(async (req, res) => {
  const out = await deleteProcedure(req.params.id);
  res.status(out.status).json(out.status === 200 ? { ok: true } : { ok: false, error: out.error || 'not found' });
}));

/* ── Knowledge, examples, phrasings ───────────────────────── */

function typeOf(req, res) {
  const t = TYPES[req.params.type];
  if (!t) res.status(404).json({ ok: false, error: `unknown memory type ${req.params.type}` });
  return t;
}

memoryRouter.get('/memory/:type', wrap(async (req, res) => {
  const t = typeOf(req, res); if (!t) return;
  const f = ListQuery.parse(req.query || {});
  const out = await listMemory(t, {
    intent: f.intent || null, scope: f.scope || null, text: f.q || null,
    needsReview: bool(f.needs_review), active: bool(f.active), limit: f.limit, offset: f.offset,
  });
  res.json({ ok: true, ...out });
}));
memoryRouter.get('/memory/:type/export', wrap(async (req, res) => {
  const t = typeOf(req, res); if (!t) return;
  const { rows } = await listMemory(t, { limit: 1000 });
  res.json({ ok: true, type: req.params.type, records: rows.map(({ id: _i, memory_type: _t, is_active: _a, needs_review: _n, embedded: _e, created_at: _c, updated_at: _u, ...r }) => r) });
}));
memoryRouter.post('/memory/:type/import', wrap(async (req, res) => {
  const t = typeOf(req, res); if (!t) return;
  const out = await importMemory(t, req.body?.records, { by: who(req), partial: req.body?.partial === true });
  res.status(out.ok ? 201 : 400).json(out);
}));
memoryRouter.get('/memory/:type/:id', wrap(async (req, res) => {
  const t = typeOf(req, res); if (!t) return;
  const rec = await getMemory(t, req.params.id);
  if (!rec) return res.status(404).json({ ok: false, error: 'not found' });
  res.json({ ok: true, record: rec });
}));
memoryRouter.post('/memory/:type', wrap(async (req, res) => {
  const t = typeOf(req, res); if (!t) return;
  const r = SCHEMAS[t].safeParse(req.body || {});
  if (!r.success) return invalid(res, issues(r.error));
  res.status(201).json({ ok: true, record: await createMemory(t, r.data, { by: who(req) }) });
}));
memoryRouter.put('/memory/:type/:id', wrap(async (req, res) => {
  const t = typeOf(req, res); if (!t) return;
  const r = SCHEMAS[t].safeParse(req.body || {});
  if (!r.success) return invalid(res, issues(r.error));
  const rec = await updateMemory(t, req.params.id, r.data, { by: who(req) });
  if (!rec) return res.status(404).json({ ok: false, error: 'not found' });
  res.json({ ok: true, record: rec });
}));
memoryRouter.patch('/memory/:type/:id', wrap(async (req, res) => {
  const t = typeOf(req, res); if (!t) return;
  const body = z.object({ is_active: z.boolean() }).strict().safeParse(req.body || {});
  if (!body.success) return res.status(400).json({ ok: false, error: 'only is_active can be patched' });
  const rec = await setMemoryActive(t, req.params.id, body.data.is_active);
  if (!rec) return res.status(404).json({ ok: false, error: 'not found' });
  res.json({ ok: true, record: rec });
}));
memoryRouter.delete('/memory/:type/:id', wrap(async (req, res) => {
  const t = typeOf(req, res); if (!t) return;
  const ok = await deleteMemory(t, req.params.id);
  res.status(ok ? 200 : 404).json({ ok });
}));
