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

/** A model-supplied argument as the connector's declared type ("2" → 2, "true" → true), or undefined. */
export function coerceArg(type, value) {
  if (value == null) return undefined;
  if (type === 'string') return typeof value === 'string' && value.length <= 2000 ? value : (typeof value === 'number' ? String(value) : undefined);
  if (type === 'number') {
    const n = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN);
    return Number.isFinite(n) ? n : undefined;
  }
  if (type === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (value === 'true' || value === 'oo' || value === 'yes') return true;
    if (value === 'false' || value === 'hindi' || value === 'no') return false;
  }
  return undefined;
}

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
  if (connector.type === 'mcp') {
    const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
    const client = new Client({ name: 'alayon-custom-tools', version: '1' });
    const signal = AbortSignal.timeout(TIMEOUT);
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers, redirect: 'error', signal } });
    try {
      await client.connect(transport, { signal, timeout: TIMEOUT });
      const result = await client.callTool({ name: connector.tool, arguments: args }, { signal, timeout: TIMEOUT });
      if (result.isError) throw new Error('The MCP tool returned an error');
      return result.structuredContent ?? result.content;
    } finally {
      await client.close().catch(() => {});
    }
  }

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
    tools = await q('SELECT name, kind, connector, description, config, secret FROM ai_custom_tools');
  } catch (e) {
    // A store whose database has not run m013 yet keeps working without custom tools.
    console.error('[custom-tools] could not load custom tools:', e.message);
    return fn();
  }
  if (!tools.length) return fn();
  const specs = tools.flatMap((tool) => {
    if (tool.kind === 'api' || tool.kind === 'sql') {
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

export const ARG_TYPES = ['string', 'number', 'boolean'];
/** Placeholders the tool fills from the conversation, not from the model. */
export const BUILTINS = {
  customer_phone: (ctx) => ctx.contactNumber || ctx.customer?.phone || ctx.session?.contact_number || null,
  customer_id: (ctx) => ctx.customer?.id ?? null,
  customer_name: (ctx) => ctx.customer?.first_name || ctx.customer?.name || null,
};
const MAX_ROWS = 50;
const PLACEHOLDER = /\{\{\s*([a-z][a-z0-9_]{0,40})\s*\}\}/g;
// Functions a SQL tool may not call: changing the session, running other SQL text, or reaching
// the server's files and catalogs.
const SQL_BLOCKED = /\b(set_config|current_setting|pg_\w+|lo_\w+|dblink\w*|query_to_\w+|table_to_\w+|cursor_to_\w+|schema_to_\w+|database_to_\w+|txid_\w+|nextval|setval)\s*\(/i;
// A schema-qualified name (public."Customer") would read past the store's own rows, and the
// system catalogs describe the whole database: a SQL tool names POS tables only, unqualified.
const SQL_OUTSIDE_STORE = /(?:\b(?:public|pg_catalog|pg_toast|information_schema)|"(?:public|pg_catalog|pg_toast|information_schema)")\s*\.|\bpg_[a-z_]+|\binformation_schema\b|\b_prisma_migrations\b/i;

const placeholders = (text) => [...String(text || '').matchAll(PLACEHOLDER)].map((m) => m[1]);

class ToolDefinitionError extends Error {}
const bad = (msg) => { throw new ToolDefinitionError(msg); };

/** The argument schema the model fills: {name: 'string'|'number'|'boolean'}. */
function argSchema(config) {
  const args = config.args && typeof config.args === 'object' && !Array.isArray(config.args) ? config.args : {};
  for (const [name, type] of Object.entries(args)) {
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(name)) bad(`Argument "${name}": use lowercase letters, digits and underscores.`);
    if (name in BUILTINS) bad(`"${name}" is filled in automatically; remove it from the arguments.`);
    if (!ARG_TYPES.includes(type)) bad(`Argument "${name}" needs a type: string, number or boolean.`);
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

function blockedAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return blockedAddress(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}

/** Tools may call public hosts. Private, loopback and link-local addresses need the host in
 *  CUSTOM_TOOL_ALLOW_HOSTS (comma separated), so a tool cannot reach the server's own network. */
export async function assertHostAllowed(url) {
  const allow = String(process.env.CUSTOM_TOOL_ALLOW_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (allow.includes(host) || allow.includes(url.host.toLowerCase())) return;
  const addresses = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((a) => a.address);
  if (!addresses.length || addresses.some(blockedAddress)) {
    throw new Error(`${host} is a private address. The server admin can allow it in CUSTOM_TOOL_ALLOW_HOSTS.`);
  }
}

function pick(data, path) {
  if (!path) return data;
  return path.split('.').reduce((v, k) => (v == null ? v : v[k]), data);
}

async function readBody(response) {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let size = 0; let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > LIMIT) throw new Error('The response is larger than 64 KB.');
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
  }
  try { return JSON.parse(text); } catch { return text.slice(0, 4000); }
}

function valuesFor(def, args, ctx) {
  const values = {};
  for (const [key, type] of Object.entries(def.args)) {
    if (args[key] == null || args[key] === '') {
      if (def.required.includes(key)) return { missing: key };
      values[key] = null;
      continue;
    }
    const v = coerceArg(type, args[key]);
    if (v === undefined) return { invalid: key };
    values[key] = v;
  }
  for (const [name, get] of Object.entries(BUILTINS)) values[name] = get(ctx) ?? null;
  return { values };
}

async function runApi(def, values, secret) {
  const used = new Set();
  const urlText = def.url.replace(PLACEHOLDER, (_, name) => { used.add(name); return encodeURIComponent(values[name] ?? ''); });
  const url = new URL(urlText);
  await assertHostAllowed(url);
  const rest = Object.fromEntries(Object.entries(values).filter(([k, v]) => k in def.args && !used.has(k) && v != null));
  const headers = { accept: 'application/json', ...def.headers };
  if (secret) headers[def.secret_header] = secret;
  if (def.method === 'GET') for (const [k, v] of Object.entries(rest)) url.searchParams.set(k, String(v));
  else headers['content-type'] = 'application/json';
  const t0 = Date.now();
  const shown = `${url.origin}${url.pathname}`; // no query string: it can carry customer details
  let response;
  try {
    response = await fetch(url, {
      method: def.method, headers, body: def.method === 'POST' ? JSON.stringify(rest) : undefined,
      redirect: 'error', signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch (e) {
    traceStep('http', { method: def.method, url: shown, ms: Date.now() - t0, error: e?.message || String(e) });
    throw e;
  }
  const body = await readBody(response);
  traceStep('http', { method: def.method, url: shown, status: response.status, ms: Date.now() - t0 });
  if (!response.ok) throw new Error(`The API answered HTTP ${response.status}${typeof body === 'string' && body ? `: ${body.slice(0, 160)}` : ''}`);
  return pick(body, def.result_path);
}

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

/** Runs an owner-written tool. Returns { ok, message, data, error? }; never throws. */
export async function runOwnTool(kind, def, { args = {}, secret = null, ctx = {} } = {}) {
  const { values, missing, invalid } = valuesFor(def, args, ctx);
  if (missing) return { ok: false, message: `Missing ${missing.replaceAll('_', ' ')}. Ask the customer for it.`, data: null, error: `missing argument ${missing}` };
  if (invalid) return { ok: false, message: `The ${invalid.replaceAll('_', ' ')} given is not valid.`, data: null, error: `invalid argument ${invalid}` };
  try {
    if (kind === 'sql') {
      const rows = await runSql(def, await posBuiltins(def, values));
      const more = rows.length > MAX_ROWS;
      const data = rows.slice(0, MAX_ROWS);
      return { ok: true, message: data.length ? `Found ${data.length}${more ? '+' : ''} record${data.length === 1 ? '' : 's'}.` : 'No matching records.', data };
    }
    const data = await runApi(def, values, secret);
    if (Buffer.byteLength(JSON.stringify(data ?? null)) > LIMIT) throw new Error('The result is larger than 64 KB; set a result path.');
    return { ok: true, message: 'The API returned data.', data };
  } catch (e) {
    const detail = String(e?.message || e).slice(0, 300);
    return { ok: false, message: kind === 'sql' ? 'The lookup could not be completed.' : 'The service could not be reached or returned an error.', data: null, error: detail };
  }
}

function ownToolSpec(tool) {
  const def = validateDefinition(tool.kind, tool.config);
  return {
    name: tool.name,
    description: tool.description,
    args: def.args,
    required_args: def.required,
    mutating: def.mutating,
    custom: tool.kind,
    handler: async (ctx = {}) => {
      const r = await runOwnTool(tool.kind, def, { args: ctx.args || {}, secret: tool.secret, ctx });
      if (!r.ok && r.error) console.error(`[custom-tools] ${tool.name}:`, r.error);
      return r;
    },
  };
}

/** POS tables (and their columns) a SQL tool can read, for the Studio editor and the generator. */
export async function sqlCatalog() {
  return posSqlCatalog();
}

export { ToolDefinitionError };
