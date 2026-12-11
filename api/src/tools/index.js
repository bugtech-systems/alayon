// src/tools/index.js
'use strict';

import { recordToolCall, withToolTrace } from './toolLog.js';
import { createRequire } from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';
import { log } from '../logger.js';
import { emitProgress } from '../runtime/progress.js';
import { businessTypeForTenant } from '../pos/client.js';

const require = createRequire(import.meta.url);

/* ──────────────────────────────────────────────────────────────
 * Registry
 * ────────────────────────────────────────────────────────────── */

const REGISTRY = new Map();
const scopedTools = new AsyncLocalStorage();
export const withToolSpecs = (specs, fn) => scopedTools.run(new Map(specs.map((spec) => [spec.name, spec])), fn);
/** A default tool lists the POS business types it serves; it is offered only to those stores.
 *  A store whose type is not known yet sees every tool. */
const servesStore = (spec, type = businessTypeForTenant()) =>
  !spec.business_types || !type || spec.business_types.includes(type);

/* The open store's settings for the default tools (ai_tool_settings, migration m018): a tool
 * switched off is gone for that store; a rewritten description and the store's guidance
 * replace what the agent and the composer read. Loaded per request and per turn by
 * withCustomTools (custom.js). */
const storeSettings = new AsyncLocalStorage();
export const withToolSettings = (rows, fn) =>
  storeSettings.run(new Map((rows || []).map((row) => [row.tool_name, row])), fn);
const settingOf = (name) => storeSettings.getStore()?.get(name) || null;

/* Who the Turn serves (tools/definition.js audience): on a customer Channel the staff-only tools
 * (customer lists, stock, staff, sales) are not offered. Set by runTurn from the Turn policy;
 * outside a Turn (Studio, REST, MCP) a signed-in person is staff. */
const toolAudience = new AsyncLocalStorage();
export const withToolAudience = (audience, fn) => toolAudience.run(audience === 'customer' ? 'customer' : 'staff', fn);
const reaches = (spec) => !spec || spec.audience !== 'staff' || toolAudience.getStore() !== 'customer';

/** A tool as the open store set it (any tool: default or its own), or undefined when the store removed it. */
function asStoreSet(spec) {
  if (!spec) return spec;
  const setting = settingOf(spec.name);
  if (!setting) return spec;
  if (setting.enabled === false) return undefined;
  if (!setting.description && !setting.guidance) return spec;
  return Object.freeze({ ...spec, description: setting.description || spec.description, guidance: setting.guidance || null });
}

/* A store's own copy of a default tool (source default_edited, kept in ai_custom_tools) takes the
 * shipped one's place; its other tools join the shipped ones. */
const resolved = (name) => {
  const scoped = scopedTools.getStore()?.get(name);
  const shipped = REGISTRY.get(name);
  if (scoped?.source === 'default_edited' && shipped) return servesStore(scoped) ? scoped : undefined;
  if (shipped) return servesStore(shipped) ? shipped : undefined;
  return scoped;
};
const lookup = (name) => {
  const spec = asStoreSet(resolved(name));
  return reaches(spec) ? spec : undefined;
};
const available = () => {
  const names = new Set([...REGISTRY.keys(), ...(scopedTools.getStore()?.keys() ?? [])]);
  return [...names].map(lookup).filter(Boolean);
};

/**
 * Every default tool this store's business type is offered, removed ones included, each with
 * the store's setting: what Studio lists so an owner can edit, remove or restore one.
 */
export function defaultToolsForStore() {
  const type = businessTypeForTenant();
  return [...REGISTRY.values()]
    .filter((spec) => spec.source === 'default' && servesStore(spec, type))
    .map((shipped) => {
      const setting = settingOf(shipped.name);
      const edited = scopedTools.getStore()?.get(shipped.name);
      const spec = edited?.source === 'default_edited' ? edited : shipped;
      return {
        spec,
        shipped,
        edited: spec !== shipped,
        enabled: setting?.enabled !== false,
        description: setting?.description || null,
        guidance: setting?.guidance || null,
        updated_at: setting?.updated_at == null ? null : Number(setting.updated_at),
        updated_by: setting?.updated_by || null,
      };
    });
}

/** True when the open store switched this default tool off. */
export const isRemovedForStore = (name) => settingOf(name)?.enabled === false && Boolean(REGISTRY.get(name) || scopedTools.getStore()?.get(name));
/** True when the tool exists but is for staff and this Turn serves a customer. */
export const isStaffOnlyHere = (name) => { const s = asStoreSet(resolved(name)); return Boolean(s) && !reaches(s); };

export function register(spec) {
  if (!spec?.name || typeof spec.handler !== 'function') {
    throw new Error(`invalid tool spec: ${spec?.name}`);
  }
  if (REGISTRY.has(spec.name)) {
    // idempotent on hot reload — keep newest
    REGISTRY.delete(spec.name);
  }
  REGISTRY.set(spec.name, Object.freeze({ mutating: false, ...spec }));
}

export function unregister(name) { return REGISTRY.delete(name); }

export function list() {
  return available().map((t) => ({
    name: t.name,
    description: t.description,
    mutating: t.mutating,
    args: t.args || t.slots,
  }));
}

export function map() {
  const out = {};
  for (const t of available()) {
    out[t.name] = {
      description: t.description,
      args: t.args || t.slots,
      mutating: t.mutating,
    };
  }
  return out;
}

export function listToolSpecs() {
  return available().map((t) => ({
    name: t.name,
    slots: t.slots,
    description: t.description,
    mutating: t.mutating,
    args: t.args || t.slots,
    required_args: t.required_args || null,
    learning: !!t.learning,
    preview: t.preview || null,
    source: t.source || (t.custom ? 'custom' : t.learning ? 'training' : 'platform'),
    business_types: t.business_types || null,
    endpoints: t.endpoints || [],
    guidance: t.guidance || null,
    inputs: t.inputs || null,
    audience: t.audience || 'everyone',
    cache_ttl_s: t.cache_ttl_s || 0,
    saves: t.saves || null,
    kind: t.kind || null,
    definition: t.definition || null,
    handler: t.handler
  }));
}

export function has(name) { return !!lookup(name); }
export function isMutating(name) { return !!lookup(name)?.mutating; }

/** Run a tool's handler and report it to a live turn (runtime/progress.js). */
async function callHandler(name, tool, ctx) {
  const t0 = Date.now();
  emitProgress({ kind: 'tool', tool: name, phase: 'start', write: !!tool.mutating });
  let ok = false;
  try {
    const result = await tool.handler(ctx);
    ok = result?.ok !== false;
    return result;
  } finally {
    emitProgress({ kind: 'tool', tool: name, phase: 'done', write: !!tool.mutating, ok, ms: Date.now() - t0 });
  }
}

export async function dispatch(name, args = {}, extra = {}) {
  const tool = lookup(name);
  if (!tool) return { ok: false, message: `Unknown tool: ${name}`, data: null };

  const t0 = Date.now();
  try {
    const ctx = {
      args,
      customer: extra.customer ?? args.customer ?? null,
      contactNumber: extra.contactNumber ?? args.phone ?? null,
    };
    const result = await callHandler(name, tool, ctx);
    const ok = result?.ok !== false;
    log.info('[tool.dispatch]', name, ok ? 'ok' : 'fail', `${Date.now() - t0}ms`);
    return {
      ok,
      message: result?.message || (ok ? 'Done.' : 'Tool failed.'),
      data: result?.data ?? null,
    };
  } catch (e) {
    log.error('[tool.dispatch]', name, e.message);
    return { ok: false, message: `Tool error: ${e.message}`, data: null };
  }
}

export async function run(name, ctx) {
  const tool = lookup(name);
  if (!tool) return { ok: false, message: `Unknown tool: ${name}`, data: null };
  const t0 = Date.now();
  try {
    const result = await callHandler(name, tool, ctx || {});
    const ok = result?.ok !== false;
    log.info('[tool]', name, ok ? 'ok' : 'fail', `${Date.now() - t0}ms`);
    return {
      ok,
      message: result?.message || (ok ? 'Done.' : 'Tool failed.'),
      data: result?.data ?? null,
    };
  } catch (e) {
    log.error('[tool]', name, e.message);
    return { ok: false, message: `Tool error: ${e.message}`, data: null };
  }
}

/**
 * Invoke a tool with a normalized context.
 *
 * Accepts both call shapes used across the codebase:
 *   runTool(name, { args, session })         // already-wrapped context
 *   runTool(name, args,   { session })       // raw args + extras
 *
 * The underlying handler is always called with:
 *   { args: {...}, session, customer, contactNumber }
 */
export async function runTool(name, argsOrCtx, extra = {}) {
  const tool = lookup(name);
  if (!tool) {
    if (isRemovedForStore(name)) return { ok: false, message: `${name} is switched off for this store.`, data: null, error: 'tool_removed' };
    if (isStaffOnlyHere(name)) return { ok: false, message: `${name} is for staff only.`, data: null, error: 'tool_staff_only' };
    return { ok: false, message: `Unknown tool: ${name}`, data: null };
  }

  // Detect an already-wrapped context: it has an `args` object that is
  // NOT itself the slots payload.
  const alreadyWrapped =
    argsOrCtx &&
    typeof argsOrCtx === 'object' &&
    typeof argsOrCtx.args === 'object' &&
    argsOrCtx.args !== null &&
    !('phone' in argsOrCtx) &&
    !('first_name' in argsOrCtx);

  const ctx = alreadyWrapped
    ? argsOrCtx
    : {
        args: argsOrCtx || {},
        session: extra.session || null,
        customer: extra.customer ?? null,
        contactNumber:
          extra.contactNumber ?? argsOrCtx?.phone ?? null,
      };

  const t0 = Date.now();
  // Every call lands in the Tool log (toolLog.js) with its input, the steps it ran and its output.
  const logged = {
    tool: name,
    channel: ctx.channel || extra.channel || 'agent',
    actor: ctx.actor || extra.actor || null,
    sessionId: ctx.session?.id || ctx.sessionId || extra.session?.id || null,
    idempotencyKey: ctx.idempotencyKey || null,
    source: tool.source || (tool.custom ? 'custom' : tool.learning ? 'training' : 'platform'),
    args: ctx.args,
  };
  let out; let error = null; let steps = [];
  try {
    const run = await withToolTrace(() => callHandler(name, tool, ctx));
    steps = run.steps;
    const result = run.value;
    const ok = result?.ok !== false;
    log.info('[ai.tool]', name, ok ? 'ok' : 'fail', `${Date.now() - t0}ms`);
    if (!ok && result?.error) error = String(result.error);
    out = {
      ok,
      message: result?.message || (ok ? 'Done.' : 'Tool failed.'),
      data: result?.data ?? null,
    };
  } catch (e) {
    log.error('[ai.tool]', name, e?.message || e);
    error = String(e?.message || e);
    steps = e?.toolSteps || steps;
    out = {
      ok: false,
      message: `Paumanhin, may technical na problema sa ${name}. Subukan ulit.`,
      data: null,
    };
  }
  if (ctx.log !== false) {
    await recordToolCall({
      ...logged,
      phase: out.ok ? (tool.mutating ? 'commit' : 'read') : 'failed',
      ok: out.ok, error: error || (out.ok ? null : out.message), message: out.message, data: out.data,
      steps, durationMs: Date.now() - t0,
    });
  }
  return { ...out, steps };
}

/* ──────────────────────────────────────────────────────────────
 * Load tool factories
 * ────────────────────────────────────────────────────────────── */

function loadFactory(name) {
  const rel = `./${name}.js`;
  let mod;
  try {
    mod = require(rel);
  } catch (e) {
    throw new Error(
      `[tools] require("${rel}") failed from ${import.meta.url}. ` +
      `Expected sibling ${name}.js. Underlying: ${e.message}`,
    );
  }
  const factory = mod?.default ?? mod;
  if (typeof factory !== 'function') {
    throw new Error(`[tools] "${name}.js" must export a factory function`);
  }
  return factory;
}



function jsonSchemaType(t) {
  switch (String(t || '').toLowerCase()) {
    case 'number':
    case 'integer':
      return { type: 'number' };
    case 'boolean':
      return { type: 'boolean' };
    case 'phone':
      return { type: 'string', format: 'phone' };
    case 'email':
      return { type: 'string', format: 'email' };
    case 'string':
    default:
      return { type: 'string' };
  }
}

function normalizeSpec(raw) {
  if (!raw) return null;
  const argsSpec = raw.args || null;
  const slots = Array.isArray(raw.slots) ? raw.slots : null;

  // `requires` comes from args keys (preferred) or the legacy slots array.
  const requires = Array.isArray(raw.required_args)
    ? raw.required_args
    : (raw.mutating ? (argsSpec ? Object.keys(argsSpec) : slots || []) : []);

  // A definition's inputs are already JSON Schema; older specs get one built from their args.
  const parameters = { type: 'object', properties: {}, required: requires };
  if (raw.inputs?.properties) {
    for (const [key, p] of Object.entries(raw.inputs.properties)) parameters.properties[key] = { ...p };
  } else if (argsSpec) {
    for (const [key, type] of Object.entries(argsSpec)) {
      parameters.properties[key] = jsonSchemaType(type);
    }
  } else if (slots) {
    for (const key of slots) {
      parameters.properties[key] = { type: 'string' };
    }
  }

  return Object.freeze({
    name: raw.name,
    description: raw.description || '',
    write: !!raw.mutating,
    requires,
    parameters,
    // Read-only tool that shows what a write would do (price, totals) before the customer confirms.
    preview: raw.preview || null,
    // The store's own note on when to use the tool and how to describe its results.
    guidance: raw.guidance || null,
    // Outputs kept as slots, and how long a read result is reused (session/slots.js).
    saves: raw.saves && Object.keys(raw.saves).length ? raw.saves : null,
    cache_ttl_s: Number(raw.cache_ttl_s) || 0,
    audience: raw.audience || 'everyone',
    business_types: raw.business_types || null,
    kind: raw.kind || null,
    source: raw.source || null,
    definition: raw.definition || null,
    handler: raw.handler,
  });
}




/** Find a raw registry entry by name. Uses `listToolSpecs()` (guaranteed
 *  source of truth) rather than relying on an internal map. */
function findRaw(name) {
  if (!name) return null;
  const all = listToolSpecs();
  return all.find((t) => t.name === name) || null;
}

/* ──────────────────────────────────────────────────────────────
 * 3) Public pipeline API
 * ────────────────────────────────────────────────────────────── */

/**
 * Catalog offered to the LLM. Reads ordered before writes so the model
 * proposes mutating tools less eagerly.
 */
export function toolsCatalog() {
  const out = [];
  for (const raw of listToolSpecs()) {
    const n = normalizeSpec(raw);
    if (!n) continue;
    out.push({
      name: n.name,
      description: n.description,
      parameters: n.parameters,
      requires: n.requires,
      write: n.write,
      guidance: n.guidance,
    });
  }
  return out.sort(
    (a, b) => Number(a.write) - Number(b.write) || a.name.localeCompare(b.name),
  );
}

/** Normalized spec for a single tool (or null). */
export function getTool(name) {
  return normalizeSpec(findRaw(name));
}

/**
 * Return the subset of `requires` that the session hasn't filled yet.
 * Empty string, null, undefined, and missing keys all count as missing.
 */
export function missingSlots(toolName, slots) {
  const spec = getTool(toolName);
  if (!spec) return [];
  const s = slots || {};
  return spec.requires.filter(
    (k) => s[k] === undefined || s[k] === null || s[k] === '',
  );
}

export function isWriteTool(name) {
  if (!name) return false;
  try {
    return !!isMutating(name);
  } catch {
    // Fall back to the normalized spec if the registry throws.
    return !!getTool(name)?.write;
  }
}


// ── Add / remove tool modules here ──
// The Alayon Studio default tools, which read and write the store's data through the
// Alayon POS API, and Training mode's own learn.* tools (internal: never listed as store tools).
const TOOL_MODULES = [
  'learning',
  'defaults',
];

for (const name of TOOL_MODULES) {
  try {
    loadFactory(name)({ register, unregister });
    log.info('[tools] loaded', name);
  } catch (e) {
    log.warn('[tools] failed to load factory', name, e.message);
  }
}

export { REGISTRY };
