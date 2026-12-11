// Custom tools. Two sources join the tool registry for the open store:
//   1. Connector tools: a name and description bound to a connector the server admin set in
//      CUSTOM_TOOL_CONNECTORS (an HTTP API, an MCP server or a fixed SQL query).
//   2. Owner-written tools (migrations/m013): an HTTP request, or a read-only SELECT over the
//      store's Alayon POS tables (pos/sqlSchema.js), with {{arg}} placeholders the agent fills
//      from the intent's slots.
// An intent must list a tool before the agent can call it.
import { traceStep } from './toolLog.js';
import pg from 'pg';
import dns from 'node:dns/promises';
import net from 'node:net';
import { currentTenant, q } from '../db.js';
import { withToolSpecs, withToolSettings } from './index.js';
import {
  normalizeDefinition, toolSpec, runDefinition, setRunners, coerceArg as coerce, BUILTINS,
  assertHostAllowed as hostAllowed, ToolDefinitionError as DefinitionError, transformNames,
} from './definition.js';
import { storeIdForTenant, posEnabled } from '../pos/client.js';
import { findCustomerByPhone, posPhone } from '../pos/data.js';
import { posScopeCtes, posSqlCatalog } from '../pos/sqlSchema.js';

const LIMIT = 64 * 1024;
const TIMEOUT = 8000;

let warnedBadConfig = false;

/** Connectors from CUSTOM_TOOL_CONNECTORS for the current store. A malformed value disables
 *  custom tools (logged once) instead of failing every turn. */
export function configuredConnectors() {
  let config;
  try {
    config = JSON.parse(process.env.CUSTOM_TOOL_CONNECTORS || '{}');
  } catch (e) {
    if (!warnedBadConfig) { warnedBadConfig = true; console.error('[custom-tools] CUSTOM_TOOL_CONNECTORS is not valid JSON:', e.message); }
    return [];
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) return [];
  return Object.entries(config).filter(([, entry]) =>
    entry?.tenant === currentTenant() && ['api', 'mcp', 'sql'].includes(entry.type));
}

/** A model-supplied argument as the declared type ("2" → 2, "true" → true), or undefined. */
export const coerceArg = coerce;

export function connectorCatalog() {
  return configuredConnectors().map(([id, connector]) => ({
    id, type: connector.type, args: connector.args || {}, mutating: writes(connector),
  }));
}

function writes(connector) {
  if (connector.type === 'sql') return false;
  if (connector.type === 'mcp') return connector.mutating !== false;
  return connector.mutating === true || (connector.method ?? 'GET') !== 'GET';
}

async function readJson(response) {
  if (!response.ok) throw new Error(`API returned HTTP ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > LIMIT) throw new Error('Tool response exceeds the size limit');
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function connectionUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid connector URL');
  return url;
}

async function invoke(connector, args) {
  if (connector.type === 'sql') {
    const connectionString = process.env[connector.dsn_env];
    if (!connectionString) throw new Error('SQL connection is not configured');
    const client = new pg.Client({ connectionString, connectionTimeoutMillis: TIMEOUT, query_timeout: TIMEOUT });
    try {
      await client.connect();
      await client.query('BEGIN READ ONLY');
      await client.query("SET LOCAL statement_timeout = '7s'");
      const values = (connector.parameters || []).map((name) => args[name] ?? null);
      const { rows } = await client.query({ text: connector.query, values, queryMode: 'extended' });
      return rows;
    } finally {
      await client.end().catch(() => {});
    }
  }

  const url = connectionUrl(connector.url);
  const headers = {};
  const token = connector.token_env && process.env[connector.token_env];
  if (connector.token_env && !token) throw new Error('Connector credential is not configured');
  if (token) headers.authorization = `Bearer ${token}`;
  if (connector.type === 'mcp') return mcpCall(url, connector.tool, args, headers);
  return httpConnector(connector, url, args, headers);
}

/** Call one tool on an MCP server (an admin connector, or an owner's MCP tool). */
async function mcpCall(url, tool, args, headers = {}) {
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const client = new Client({ name: 'alayon-custom-tools', version: '1' });
  const signal = AbortSignal.timeout(TIMEOUT);
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers, redirect: 'error', signal } });
  try {
    await client.connect(transport, { signal, timeout: TIMEOUT });
    const result = await client.callTool({ name: tool, arguments: args }, { signal, timeout: TIMEOUT });
    if (result.isError) throw new Error('The MCP tool returned an error');
    return result.structuredContent ?? result.content;
  } finally {
    await client.close().catch(() => {});
  }
}

async function httpConnector(connector, url, args, headers) {
  const method = connector.method ?? 'GET';
  if (!['GET', 'POST'].includes(method)) throw new Error('Unsupported API method');
  if (method === 'GET') {
    for (const [key, value] of Object.entries(args)) url.searchParams.set(key, String(value));
  } else {
    headers['content-type'] = 'application/json';
  }
  return readJson(await fetch(url, {
    method, headers, body: method === 'POST' ? JSON.stringify(args) : undefined,
    redirect: 'error', signal: AbortSignal.timeout(TIMEOUT),
  }));
}

export async function withCustomTools(fn) {
  // The store's default tool settings (m018) ride along with its custom tools.
  const settings = await q('SELECT tool_name, enabled, description, guidance, updated_by, updated_at FROM ai_tool_settings')
    .catch((e) => { console.error('[custom-tools] could not load default tool settings:', e.message); return []; });
  const inner = fn;
  fn = () => withToolSettings(settings, inner);
  const connectors = new Map(configuredConnectors());
  let tools;
  try {
    tools = await q('SELECT name, kind, connector, description, config, secret, spec, base_tool FROM ai_custom_tools');
  } catch (e) {
    // A store whose database has not run m013 yet keeps working without custom tools.
    console.error('[custom-tools] could not load custom tools:', e.message);
    return fn();
  }
  if (!tools.length) return fn();
  const specs = tools.flatMap((tool) => {
    if (tool.kind !== 'connector') {
      try { return [ownToolSpec(tool)]; } catch (e) {
        console.error(`[custom-tools] ${tool.name} is not valid:`, e.message);
        return [];
      }
    }
    const connector = connectors.get(tool.connector);
    if (!connector) return [];
    const schema = connector.args || {};
    const required = connector.required || Object.keys(schema);
    return [{
      name: tool.name,
      description: tool.description,
      args: schema,
      required_args: required,
      mutating: writes(connector),
      handler: async ({ args }) => {
        const payload = {};
        for (const [key, type] of Object.entries(schema)) {
          if (args[key] == null && !required.includes(key)) continue;
          const value = coerceArg(type, args[key]);
          if (value === undefined) return { ok: false, message: `Invalid or missing argument: ${key}` };
          payload[key] = value;
        }
        try {
          const data = await invoke(connector, payload);
          if (Buffer.byteLength(JSON.stringify(data ?? null)) > LIMIT) throw new Error('Output too large');
          return { ok: true, message: 'Connector returned data.', data };
        } catch {
          return { ok: false, message: 'The configured connector could not complete the request.' };
        }
      },
    }];
  });
  return withToolSpecs(specs, fn);
}

/* ── Owner-written tools ──────────────────────────────────────── */

export { ARG_TYPES, BUILTINS } from './definition.js';
const MAX_ROWS = 50;
const PLACEHOLDER = /\{\{\s*([a-z][a-z0-9_]{0,40})\s*\}\}/g;
// Functions a SQL tool may not call: changing the session, running other SQL text, or reaching
// the server's files and catalogs.
const SQL_BLOCKED = /\b(set_config|current_setting|pg_\w+|lo_\w+|dblink\w*|query_to_\w+|table_to_\w+|cursor_to_\w+|schema_to_\w+|database_to_\w+|txid_\w+|nextval|setval)\s*\(/i;
// A schema-qualified name (public."Customer") would read past the store's own rows, and the
// system catalogs describe the whole database: a SQL tool names POS tables only, unqualified.
const SQL_OUTSIDE_STORE = /(?:\b(?:public|pg_catalog|pg_toast|information_schema)|"(?:public|pg_catalog|pg_toast|information_schema)")\s*\.|\bpg_[a-z_]+|\binformation_schema\b|\b_prisma_migrations\b/i;

const placeholders = (text) => [...String(text || '').matchAll(PLACEHOLDER)].map((m) => m[1]);

const ToolDefinitionError = DefinitionError;
const bad = (msg) => { throw new ToolDefinitionError(msg); };

/** The argument schema the model fills: {name: 'string'|'number'|'boolean'}. */
function argSchema(config) {
  const args = config.args && typeof config.args === 'object' && !Array.isArray(config.args) ? config.args : {};
  for (const [name, type] of Object.entries(args)) {
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(name)) bad(`Argument "${name}": use lowercase letters, digits and underscores.`);
    if (name in BUILTINS) bad(`"${name}" is filled in automatically; remove it from the arguments.`);
    if (!['string', 'number', 'boolean'].includes(type)) bad(`Argument "${name}" needs a type: string, number or boolean.`);
  }
  const required = Array.isArray(config.required) ? config.required.filter((n) => n in args) : Object.keys(args);
  return { args, required };
}

function checkPlaceholders(text, args, where) {
  for (const name of placeholders(text)) {
    if (!(name in args) && !(name in BUILTINS)) bad(`${where} uses {{${name}}}, which is not an argument. Add it, or use ${Object.keys(BUILTINS).map((b) => `{{${b}}}`).join(', ')}.`);
  }
}

/** Turns {{name}} placeholders into $1, $2… so every value is a bound parameter, never SQL text. */
export function compileSql(query) {
  const order = [];
  const text = String(query).replace(PLACEHOLDER, (_, name) => {
    let i = order.indexOf(name);
    if (i < 0) { order.push(name); i = order.length - 1; }
    return `$${i + 1}`;
  });
  return { text, order };
}

/** Checks an owner-written definition and returns it normalised. Throws a readable message. */
export function validateDefinition(kind, raw = {}) {
  const config = raw && typeof raw === 'object' ? raw : {};
  const { args, required } = argSchema(config);
  if (kind === 'sql') {
    let query = String(config.query || '').trim().replace(/;\s*$/, '');
    if (!query) bad('Write the SELECT query.');
    if (query.length > 4000) bad('The query is too long (4000 characters at most).');
    if (!/^(select|with)\b/i.test(query)) bad('Only a SELECT (or WITH … SELECT) query can be a tool.');
    if (query.includes(';')) bad('One statement only: remove the semicolons.');
    if (/\$\d/.test(query)) bad('Use {{name}} placeholders for arguments, not $1.');
    if (/--|\/\*/.test(query)) bad('Remove the comments from the query.');
    if (SQL_BLOCKED.test(query)) bad('The query calls a function tools may not use.');
    if (SQL_OUTSIDE_STORE.test(query.replace(/'[^']*'/g, "''"))) bad('Name POS tables without a schema, e.g. "Customer", and leave out the system catalogs.');
    if (/\b(insert|update|delete|merge|truncate|alter|drop|create|grant|revoke|copy|call|do|lock|vacuum|refresh)\b/i.test(query.replace(/'[^']*'/g, "''"))) {
      bad('A query tool only reads data; it cannot change it.');
    }
    checkPlaceholders(query, args, 'The query');
    return { query, args, required, mutating: false };
  }
  if (kind === 'api') {
    const method = String(config.method || 'GET').toUpperCase();
    if (!['GET', 'POST'].includes(method)) bad('The method must be GET or POST.');
    const urlText = String(config.url || '').trim();
    if (!urlText) bad('Enter the URL to call.');
    let url;
    try { url = new URL(urlText.replace(PLACEHOLDER, 'x')); } catch { bad('The URL is not valid.'); }
    if (!['http:', 'https:'].includes(url.protocol)) bad('The URL must start with http:// or https://.');
    if (url.username || url.password) bad('Do not put a user name or password in the URL; use the secret header.');
    if (/\{\{/.test(urlText.split(/[/?#]/).slice(0, 3).join('/'))) bad('Placeholders cannot change the host; use them in the path or query.');
    checkPlaceholders(urlText, args, 'The URL');
    const headers = {};
    for (const [k, v] of Object.entries(config.headers && typeof config.headers === 'object' ? config.headers : {})) {
      if (!/^[a-z0-9-]{1,60}$/i.test(k) || ['host', 'content-length', 'cookie'].includes(k.toLowerCase())) bad(`Header "${k}" is not allowed.`);
      if (typeof v !== 'string' || v.length > 500) bad(`Header "${k}" needs a short text value.`);
      headers[k] = v;
    }
    const secretHeader = String(config.secret_header || 'authorization').trim();
    if (!/^[a-z0-9-]{1,60}$/i.test(secretHeader)) bad('The secret header name is not valid.');
    const resultPath = String(config.result_path || '').trim();
    if (resultPath && !/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/.test(resultPath)) bad('The result path looks like data.items: names separated by dots.');
    const mutating = typeof config.mutating === 'boolean' ? config.mutating : method !== 'GET';
    return { method, url: urlText, args, required, headers, secret_header: secretHeader, result_path: resultPath || null, mutating };
  }
  return bad('A tool is either an API call or a SQL query.');
}

/** Tools may call public hosts; private addresses need CUSTOM_TOOL_ALLOW_HOSTS (tools/definition.js). */
export const assertHostAllowed = hostAllowed;

/* ── SQL tools: the store's rows of the Alayon POS database ─────────── */

let posPool = null;
let posTables = null; // every table in the POS database, so unknown ones read as empty

function posDb() {
  if (posPool) return posPool;
  const connectionString = process.env.POS_DATABASE_URL;
  if (!connectionString) throw new Error('SQL tools need the POS database: the server admin sets POS_DATABASE_URL (a read-only user).');
  posPool ||= new pg.Pool({ connectionString, max: Number(process.env.POS_DATABASE_POOL || 3), connectionTimeoutMillis: TIMEOUT, idleTimeoutMillis: 30_000 });
  return posPool;
}

/** Test hook: use another pool (or none). */
export function setPosSqlPool(pool) { posPool = pool; posTables = null; }

/** The statement a SQL tool runs: the owner's query inside the store's table scope, row-capped. */
export function scopedSql(query, existingTables = null) {
  const { text, order } = compileSql(query);
  const store = `$${order.length + 1}::text`;
  return { text: `WITH ${posScopeCtes(store, existingTables)}\nSELECT * FROM (${text}) AS tool_result LIMIT ${MAX_ROWS + 1}`, order };
}

async function runSql(def, values) {
  const storeId = storeIdForTenant();
  if (!storeId) throw new Error('This store is not linked to a POS store.');
  const client = await posDb().connect();
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout = '5s'");
    posTables ||= (await client.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'")).rows.map((r) => r.table_name);
    const { text, order } = scopedSql(def.query, posTables);
    const t0 = Date.now();
    let rows;
    try {
      ({ rows } = await client.query({ text, values: [...order.map((name) => values[name] ?? null), storeId] }));
    } catch (e) {
      traceStep('sql', { query: def.query, params: order, ms: Date.now() - t0, error: e?.message || String(e) });
      throw e;
    }
    traceStep('sql', { query: def.query, params: order, rows: rows.length, ms: Date.now() - t0 });
    await client.query('COMMIT');
    return rows;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** SQL tools compare against POS rows: the phone as the POS keeps it, and the POS customer id. */
async function posBuiltins(def, values) {
  const out = { ...values };
  if (values.customer_phone) out.customer_phone = posPhone(values.customer_phone);
  out.customer_id = null;
  if (placeholders(def.query).includes('customer_id') && values.customer_phone && posEnabled()) {
    out.customer_id = (await findCustomerByPhone(values.customer_phone).catch(() => null))?.id ?? null;
  }
  return out;
}

/** The SQL runner a definition calls (tools/definition.js runs every other kind itself). */
async function runSqlDefinition(def, values) {
  const rows = await runSql(def.config, await posBuiltins(def.config, values));
  const more = rows.length > MAX_ROWS;
  const data = rows.slice(0, MAX_ROWS);
  return { ok: true, message: data.length ? `Found ${data.length}${more ? '+' : ''} record${data.length === 1 ? '' : 's'}.` : 'No matching records.', data };
}

setRunners({
  sql: runSqlDefinition,
  mcp: (def, payload, { secret }) => mcpCall(connectionUrl(def.config.url), def.config.tool, payload, secret ? { [def.config.secret_header]: secret } : {}),
  posCustomer: async (ctx, values) => {
    const { resolveToolCustomer, customerView } = await import('../pos/data.js');
    const c = await resolveToolCustomer({ ...ctx, args: { ...(ctx.args || {}), contact_number: values.contact_number || values.customer_phone } });
    return c ? { ...customerView(c), id: c.id } : null;
  },
});

/** A saved row (ai_custom_tools) as its definition. An edited default keeps the default's transform. */
export function definitionFromRow(row) {
  const spec = row.spec && typeof row.spec === 'object' ? row.spec : {};
  return normalizeDefinition({ ...spec, name: row.name, kind: row.kind, description: row.description, connector: row.connector, config: row.config },
    { origin: row.base_tool ? 'default' : 'custom', sqlCheck: (c) => validateDefinition('sql', c) });
}

/**
 * Runs an owner-written tool from its definition, or from a config as saved before definitions
 * (validateDefinition's shape). Returns { ok, message, data, error? }; never throws.
 */
export async function runOwnTool(kind, def, { args = {}, secret = null, ctx = {} } = {}) {
  let full = def;
  if (!def?.format) {
    // validateDefinition's output: the call and its arguments in one object.
    full = kind === 'sql'
      ? normalizeDefinition({ name: 'custom.draft', kind, description: 'draft', config: { query: def.query, args: def.args, required: def.required } }, {})
      : normalizeDefinition({ name: 'custom.draft', kind, description: 'draft', effect: def.mutating ? 'write' : 'read', config: { ...def, args: def.args, required: def.required } }, {});
  }
  return runDefinition(full, { args, ctx, secret });
}

function ownToolSpec(tool) {
  const def = definitionFromRow(tool);
  const spec = toolSpec(def, { secret: tool.secret, source: tool.base_tool ? 'default_edited' : 'custom' });
  return Object.freeze({
    ...spec,
    handler: async (ctx = {}) => {
      const r = await spec.handler(ctx);
      if (!r.ok && r.error) console.error(`[custom-tools] ${tool.name}:`, r.error);
      return r;
    },
  });
}

/** Transforms an owner tool may name (the shared ones). */
export const sharedTransforms = () => transformNames({ sharedOnly: true });

/** POS tables (and their columns) a SQL tool can read, for the Studio editor and the generator. */
export async function sqlCatalog() {
  return posSqlCatalog();
}

export { ToolDefinitionError };
