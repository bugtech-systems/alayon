// src/tools/definition.js
// One tool definition. A default tool, an owner's SQL or API tool, an MCP tool and a connector
// tool are all written the same way, and everything else is built from it: the registry spec the
// agent calls, the LangChain and MCP schemas, the catalog Studio lists, and the export bundle.
//
//   {
//     format: 'alayon.tool/1',
//     name, description, guidance?,
//     inputs: { type: 'object', properties: { quantity: { type: 'number' } }, required: ['quantity'] },
//     effect: 'read' | 'write',          // a write needs the customer's confirmation first
//     audience: 'everyone' | 'staff',    // staff tools are never offered on customer Channels
//     business_types: null | ['LAUNDRY', ...],
//     cache_ttl_s: 0..3600,              // a read result this fresh is reused instead of calling again
//     saves: { slot: 'field.in.result' },// outputs kept as slots (session/slots.js)
//     preview: null | 'order_quote',     // the read a write shows before "yes"
//     kind: 'api' | 'sql' | 'mcp' | 'connector',
//     config: { ... }                    // per kind, below
//   }
//
// api:  { connection: 'pos' | 'http', base_url?, headers?, secret_header?,
//         steps: [{ method, path, query?, body?, when?, as?, optional?, result? } | { use: 'pos_customer', as? }],
//         output?: { from, where, fields, keep, match, limit, as, object, extra, message },
//         transform?: '<name>', endpoints?: ['GET /catalog'] }
//       'pos' calls the Alayon POS API as the Store's own agent user; 'http' calls base_url.
//       A transform is named code for logic the steps cannot say (tools/defaults.js registers them).
// sql:  { query }       one read-only SELECT over the Store's POS rows (tools/custom.js runs it)
// mcp:  { url, tool }   a tool on an MCP server
// connector: { connector }  a connector the server admin configured (CUSTOM_TOOL_CONNECTORS)
//
// Templates: {{args.x}}, {{steps.<as>.<field>}}, {{customer_phone}}; a bare {{x}} reads args.x.
// "a,b" takes the first that has a value; filters follow "|": lower, upper, php, pesos, snake_upper,
// manila_day_start, manila_day_end, default:<text>, if:<text>.
import dns from 'node:dns/promises';
import net from 'node:net';
import { traceStep } from './toolLog.js';
import { posRequest, PosError, ACCOUNT_CODES, businessTypeForTenant } from '../pos/client.js';

export const TOOL_FORMAT = 'alayon.tool/1';
export const BUNDLE_FORMAT = 'alayon.tools/1';
export const KINDS = ['api', 'sql', 'mcp', 'connector'];
export const ARG_TYPES = ['string', 'number', 'boolean'];
const LIMIT = 64 * 1024;
const TIMEOUT = 8000;
const NAME = /^[a-z][a-z0-9_.]{1,80}$/;
const ARG = /^[a-z][a-z0-9_]{0,40}$/;
const METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'];

export class ToolDefinitionError extends Error {}
const bad = (msg) => { throw new ToolDefinitionError(msg); };
const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);
const has = (v) => v !== null && v !== undefined && !(typeof v === 'string' && v.trim() === '') && !(Array.isArray(v) && !v.length);

/** Placeholders the tool fills from the conversation, not from the model. */
export const BUILTINS = {
  customer_phone: (ctx) => ctx.contactNumber || ctx.customer?.phone || ctx.session?.contact_number || null,
  customer_id: (ctx) => ctx.customer?.id ?? null,
  customer_name: (ctx) => ctx.customer?.first_name || ctx.customer?.name || null,
};

/* ── Inputs ─────────────────────────────────────────────────────── */

const LEGACY_TYPES = { number: { type: 'number' }, integer: { type: 'number' }, boolean: { type: 'boolean' },
  phone: { type: 'string', format: 'phone' }, email: { type: 'string', format: 'email' }, string: { type: 'string' } };

/** { name: 'string'|'phone'|... } and a required list, as JSON Schema. */
export function inputsFrom(args = {}, required = []) {
  const properties = {};
  for (const [k, t] of Object.entries(isObject(args) ? args : {})) properties[k] = { ...(LEGACY_TYPES[String(t).toLowerCase()] || LEGACY_TYPES.string) };
  return { type: 'object', properties, required: (required || []).filter((k) => k in properties) };
}

/** JSON Schema inputs as { name: 'string'|'number'|'boolean'|'phone'|'email' } (what older callers read). */
export function argsOf(inputs) {
  return Object.fromEntries(Object.entries(inputs?.properties || {}).map(([k, p]) => [k, p.format === 'phone' || p.format === 'email' ? p.format : (p.type || 'string')]));
}

function checkInputs(inputs, { origin = 'custom' } = {}) {
  if (!isObject(inputs) || !isObject(inputs.properties)) bad('inputs needs properties: { name: { type } }.');
  const properties = {};
  for (const [name, p] of Object.entries(inputs.properties)) {
    if (!ARG.test(name)) bad(`Input "${name}": use lowercase letters, digits and underscores.`);
    // A default tool may take the customer as an input (staff look up someone else); an owner tool gets it filled in.
    if (name in BUILTINS && origin !== 'default') bad(`"${name}" is filled in automatically; remove it from the inputs.`);
    const type = String(p?.type || 'string');
    if (!ARG_TYPES.includes(type)) bad(`Input "${name}" needs a type: string, number or boolean.`);
    properties[name] = { type, ...(p.format ? { format: String(p.format) } : {}), ...(p.description ? { description: String(p.description).slice(0, 300) } : {}) };
  }
  const required = Array.isArray(inputs.required) ? inputs.required.filter((k) => k in properties) : [];
  return { type: 'object', properties, required };
}

/** The zod object the model fills, shared by the LangChain and MCP adapters. */
export function zodShape(inputs, z) {
  const shape = {};
  const required = new Set(inputs?.required || []);
  for (const [key, p] of Object.entries(inputs?.properties || {})) {
    let field = p.type === 'number' || p.type === 'integer' ? z.number() : p.type === 'boolean' ? z.boolean()
      : p.type === 'array' ? z.array(z.any()) : p.type === 'object' ? z.record(z.string(), z.any()) : z.string();
    if (p.description) field = field.describe(p.description);
    shape[key] = required.has(key) ? field : field.optional().nullable();
  }
  return shape;
}

/** A model-supplied argument as the declared type ("2" → 2, "true" → true), or undefined. */
export function coerceArg(type, value) {
  if (value == null) return undefined;
  if (type === 'string' || type === 'phone' || type === 'email') return typeof value === 'string' && value.length <= 2000 ? value : (typeof value === 'number' ? String(value) : undefined);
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

/* ── Templates ──────────────────────────────────────────────────── */

const PLACEHOLDER = /\{\{\s*([^{}]+?)\s*\}\}/g;
const manilaIso = (d, end = false) => {
  if (!d) return null;
  const t = Date.parse(/T/.test(d) ? d : `${d}T${end ? '23:59:59.999' : '00:00:00.000'}+08:00`);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const pesos = (cents) => Math.round(Number(cents) || 0) / 100;
const php = (cents) => `₱${pesos(cents).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const FILTERS = {
  lower: (v) => (v == null ? v : String(v).toLowerCase()),
  upper: (v) => (v == null ? v : String(v).toUpperCase()),
  snake_upper: (v) => (v == null ? v : String(v).toUpperCase().trim().replace(/\s+/g, '_')),
  spaced: (v) => (v == null ? v : String(v).replace(/_/g, ' ')),
  php: (v) => php(v),
  pesos: (v) => pesos(v),
  boolean: (v) => !!v,
  manila_day_start: (v) => manilaIso(v),
  manila_day_end: (v) => manilaIso(v, true),
  default: (v, arg) => (has(v) ? v : (arg === undefined ? v : (/^-?\d+(\.\d+)?$/.test(arg) ? Number(arg) : arg === 'null' ? null : arg))),
  if: (v, arg = '') => (v ? arg : ''),
};
export const TEMPLATE_FILTERS = Object.keys(FILTERS);

const dig = (obj, path) => String(path).split('.').filter(Boolean).reduce((o, k) => (o == null ? undefined : o[k]), obj);

/** One "{{...}}" expression against a scope: "args.to,args.from|manila_day_end". */
function evaluate(expr, scope) {
  const [paths, ...filters] = String(expr).split('|');
  let v;
  for (const p of paths.split(',').map((s) => s.trim()).filter(Boolean)) {
    const root = p.split('.')[0];
    v = ['args', 'steps', 'row', 'data', 'ctx'].includes(root) || root in (scope || {}) ? dig(scope, p) : (dig(scope.row, p) ?? dig(scope.args, p));
    if (has(v)) break;
  }
  for (const f of filters) {
    const i = f.indexOf(':');
    const name = (i < 0 ? f : f.slice(0, i)).trim();
    if (!FILTERS[name]) bad(`Unknown filter "${name}". Use ${TEMPLATE_FILTERS.join(', ')}.`);
    v = FILTERS[name](v, i < 0 ? undefined : f.slice(i + 1));
  }
  return v;
}

/** A template: "{{x}}" alone keeps the value's type; text gets the values as text. */
export function fill(template, scope = {}, { encode = null } = {}) {
  if (typeof template !== 'string') {
    if (Array.isArray(template)) return template.map((t) => fill(t, scope, { encode }));
    if (isObject(template)) return Object.fromEntries(Object.entries(template).map(([k, t]) => [k, fill(t, scope, { encode })]));
    return template;
  }
  const whole = template.match(/^\{\{\s*([^{}]+?)\s*\}\}$/);
  if (whole) return evaluate(whole[1], scope);
  return template.replace(PLACEHOLDER, (_, expr) => {
    const v = evaluate(expr, scope);
    if (v == null) return '';
    return encode ? encode(String(v)) : String(v);
  });
}

const placeholderNames = (text) => [...String(text || '').matchAll(PLACEHOLDER)]
  .flatMap((m) => m[1].split('|')[0].split(',').map((s) => s.trim()));

/* ── Checking a definition ──────────────────────────────────────── */

function checkRefs(text, inputs, where, stepNames = new Set()) {
  for (const ref of placeholderNames(text)) {
    const [root, name] = ref.split('.');
    if (root === 'args') { if (!(name in inputs.properties)) bad(`${where} uses {{${ref}}}, which is not an input.`); continue; }
    if (root === 'steps') { if (!stepNames.has(name)) bad(`${where} uses {{${ref}}}: no earlier step is named ${name}.`); continue; }
    if (root === 'row' || root === 'data') continue;
    if (!ref.includes('.') && !(ref in inputs.properties) && !(ref in BUILTINS)) {
      bad(`${where} uses {{${ref}}}, which is not an input. Add it, or use ${Object.keys(BUILTINS).map((b) => `{{${b}}}`).join(', ')}.`);
    }
  }
}

function checkPath(path, where) {
  const p = String(path || '');
  if (!p.startsWith('/') || p.includes('..') || /:\/\//.test(p) || /^\/\{\{/.test(p)) bad(`${where}: the path starts with / and stays on the connection (no "..", no host).`);
  return p;
}

function checkApiConfig(config, inputs, effect, origin) {
  const connection = config.connection === 'pos' ? 'pos' : 'http';
  const out = { connection };
  if (connection === 'http') {
    const base = String(config.base_url || '').trim();
    let url;
    try { url = new URL(base); } catch { bad('Enter the base URL to call (https://...).'); }
    if (!['http:', 'https:'].includes(url.protocol)) bad('The URL must start with http:// or https://.');
    if (url.username || url.password) bad('Do not put a user name or password in the URL; use the secret header.');
    if (/\{\{/.test(base)) bad('Placeholders cannot change the host; use them in the path or query.');
    out.base_url = base.replace(/\/+$/, '');
    const headers = {};
    for (const [k, v] of Object.entries(isObject(config.headers) ? config.headers : {})) {
      if (!/^[a-z0-9-]{1,60}$/i.test(k) || ['host', 'content-length', 'cookie'].includes(k.toLowerCase())) bad(`Header "${k}" is not allowed.`);
      if (typeof v !== 'string' || v.length > 500) bad(`Header "${k}" needs a short text value.`);
      headers[k] = v;
    }
    out.headers = headers;
    out.secret_header = String(config.secret_header || 'authorization').trim();
    if (!/^[a-z0-9-]{1,60}$/i.test(out.secret_header)) bad('The secret header name is not valid.');
  }
  const names = new Set();
  const steps = Array.isArray(config.steps) ? config.steps : [];
  if (!steps.length && !config.transform) bad('An API tool needs at least one step.');
  if (steps.length > 8) bad('Eight steps at most.');
  out.steps = steps.map((s, i) => {
    const where = `Step ${i + 1}`;
    if (!isObject(s)) bad(`${where} is not a step.`);
    const as = s.as ? String(s.as) : `step${i + 1}`;
    if (!ARG.test(as)) bad(`${where}: "as" is a short lowercase name.`);
    if (s.use) {
      if (s.use !== 'pos_customer' || connection !== 'pos') bad(`${where}: "use" is pos_customer, on the POS connection.`);
      names.add(as);
      return { use: 'pos_customer', as };
    }
    const method = String(s.method || 'GET').toUpperCase();
    if (!METHODS.includes(method)) bad(`${where}: the method is ${METHODS.join(', ')}.`);
    if (method !== 'GET' && effect === 'read' && !s.dry_run && origin !== 'default') bad(`${where} sends ${method}: a tool that changes data is a write tool (effect: write).`);
    const path = checkPath(s.path, where);
    checkRefs(path, inputs, where, names);
    for (const part of ['query', 'body']) if (s[part] !== undefined) checkRefs(JSON.stringify(s[part]), inputs, `${where} ${part}`, names);
    if (s.when !== undefined) checkRefs(JSON.stringify(s.when), inputs, `${where} when`, names);
    const step = { method, path, as };
    for (const k of ['query', 'body', 'when', 'result']) if (s[k] !== undefined) step[k] = s[k];
    if (s.optional) step.optional = true;
    if (s.dry_run) step.dry_run = true;
    if (s.send_args) step.send_args = true;
    names.add(as);
    return step;
  });
  if (config.output !== undefined) {
    if (!isObject(config.output)) bad('output is an object.');
    checkRefs(JSON.stringify(config.output.from || ''), inputs, 'output', names);
    out.output = config.output;
  }
  if (config.transform) out.transform = String(config.transform);
  if (Array.isArray(config.endpoints)) out.endpoints = config.endpoints.map(String).slice(0, 20);
  return out;
}

/**
 * A definition checked and in its one shape. Accepts an owner tool row as it was saved before this
 * format ({ name, kind, description, config: { url, method, args, required, result_path, ... } }).
 * Throws ToolDefinitionError with a message a person can act on.
 */
export function normalizeDefinition(raw = {}, { origin = 'custom', sqlCheck = null } = {}) {
  if (!isObject(raw)) bad('A tool definition is an object.');
  const kind = raw.kind || (raw.connector ? 'connector' : null);
  if (!KINDS.includes(kind)) bad('A tool is an API call, a SQL query, an MCP tool or a connector.');
  const name = String(raw.name || '').trim();
  if (!NAME.test(name)) bad('The tool name is lowercase letters, digits, dots and underscores.');
  const description = String(raw.description || '').trim();
  if (!description) bad('Describe what the tool does: the agent reads it to pick the tool.');
  const config = isObject(raw.config) ? { ...raw.config } : {};

  // Before this format an owner tool kept its inputs and its one call in config.
  const legacyApi = kind === 'api' && !config.steps && config.url;
  const inputs = checkInputs(raw.inputs || inputsFrom(config.args || raw.args || {}, Array.isArray(config.required) ? config.required : Object.keys(config.args || raw.args || {})), { origin });
  const legacyWrite = typeof config.mutating === 'boolean' ? config.mutating : (legacyApi ? String(config.method || 'GET').toUpperCase() !== 'GET' : false);
  const effect = raw.effect === 'write' || raw.effect === 'read' ? raw.effect : (raw.mutating === true || legacyWrite ? 'write' : 'read');

  let cfg;
  if (kind === 'api') {
    if (legacyApi) {
      const url = String(config.url).trim();
      let u;
      try { u = new URL(url.replace(PLACEHOLDER, 'x')); } catch { bad('The URL is not valid.'); }
      if (/\{\{/.test(url.split(/[/?#]/).slice(0, 3).join('/'))) bad('Placeholders cannot change the host; use them in the path or query.');
      const base = `${u.protocol}//${url.split(/[/?#]/)[2]}`;
      cfg = checkApiConfig({
        connection: 'http', base_url: base, headers: config.headers, secret_header: config.secret_header,
        steps: [{ method: config.method || 'GET', path: url.slice(base.length) || '/', send_args: true, result: config.result_path || undefined }],
      }, inputs, effect, origin);
    } else {
      cfg = checkApiConfig(config, inputs, effect, origin);
    }
  } else if (kind === 'sql') {
    cfg = sqlCheck ? sqlCheck({ ...config, args: argsOf(inputs), required: inputs.required }) : { query: String(config.query || '') };
    cfg = { query: cfg.query };
    if (effect === 'write') bad('A query tool only reads data; it cannot change it.');
  } else if (kind === 'mcp') {
    const url = String(config.url || '').trim();
    try { new URL(url); } catch { bad('Enter the MCP server URL.'); }
    if (!config.tool) bad('Name the tool on the MCP server.');
    cfg = { url, tool: String(config.tool), secret_header: String(config.secret_header || 'authorization') };
  } else {
    cfg = { connector: String(raw.connector || config.connector || '') };
    if (!cfg.connector) bad('Pick the connector.');
  }

  const saves = isObject(raw.saves) ? raw.saves : Array.isArray(raw.saves) ? Object.fromEntries(raw.saves.map((f) => [f, f])) : {};
  for (const [slot, path] of Object.entries(saves)) {
    if (!ARG.test(slot) || !/^[A-Za-z0-9_.]+$/.test(String(path))) bad(`saves.${slot}: a slot name and a field such as reference or products.0.product_id.`);
  }
  const ttl = Number(raw.cache_ttl_s || 0);
  if (!Number.isFinite(ttl) || ttl < 0 || ttl > 3600) bad('cache_ttl_s is 0 to 3600 seconds.');
  if (ttl && effect === 'write') bad('A write tool is never answered from an earlier result: leave cache_ttl_s at 0.');
  const types = Array.isArray(raw.business_types) && raw.business_types.length ? raw.business_types.map((t) => String(t).toUpperCase()) : null;

  return Object.freeze({
    format: TOOL_FORMAT,
    name,
    description: description.slice(0, 600),
    guidance: raw.guidance ? String(raw.guidance).slice(0, 1000) : null,
    inputs,
    effect,
    audience: raw.audience === 'staff' || raw.admin_only ? 'staff' : 'everyone',
    business_types: types,
    cache_ttl_s: ttl,
    saves,
    preview: raw.preview ? String(raw.preview) : null,
    kind,
    config: cfg,
  });
}

/* ── Running a definition ───────────────────────────────────────── */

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

/** The connections a step can call. Tests pass their own (a fake POS). */
export const CONNECTIONS = {
  pos: { request: (method, path, body) => posRequest(path, { method, body }) },
  http: {
    async request(method, url, body, headers) {
      const u = new URL(url);
      await assertHostAllowed(u);
      const response = await fetch(u, {
        method, headers: { accept: 'application/json', ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT),
      });
      const data = await readBody(response);
      if (!response.ok) throw Object.assign(new Error(`The API answered HTTP ${response.status}${typeof data === 'string' && data ? `: ${data.slice(0, 160)}` : ''}`), { status: response.status });
      return data;
    },
  },
};

const TRANSFORMS = new Map();
const SQL = { run: null };
const RUNNERS = { mcp: null, connector: null, pos_customer: null };
/** Named code a definition may use (tools/defaults.js registers the POS ones). */
export function registerTransform(name, fn, { shared = false } = {}) { TRANSFORMS.set(name, { fn, shared }); }
export const transformNames = ({ sharedOnly = false } = {}) => [...TRANSFORMS].filter(([, t]) => !sharedOnly || t.shared).map(([n]) => n);
/** custom.js gives the SQL, MCP and connector runners (they hold pools and admin config). */
export function setRunners({ sql, mcp, connector, posCustomer } = {}) {
  if (sql) SQL.run = sql;
  if (mcp) RUNNERS.mcp = mcp;
  if (connector) RUNNERS.connector = connector;
  if (posCustomer) RUNNERS.pos_customer = posCustomer;
}

/** The inputs as their declared types, required ones checked, with the builtins. */
export function valuesFor(def, args = {}, ctx = {}) {
  const values = {};
  const types = argsOf(def.inputs);
  // A transform (a default tool's POS logic) reads the customer from the conversation itself and
  // checks its own inputs: it gets them as given, typed where they parse.
  if (def.kind === 'api' && def.config.transform && !def.config.steps.length) {
    const out = { ...args };
    for (const [key, type] of Object.entries(types)) {
      const v = coerceArg(type, args[key]);
      if (v !== undefined) out[key] = v;
    }
    return { values: out };
  }
  for (const [key, type] of Object.entries(types)) {
    if (args[key] == null || args[key] === '') {
      if (def.inputs.required.includes(key)) return { missing: key };
      values[key] = null;
      continue;
    }
    const v = coerceArg(type, args[key]);
    if (v === undefined) return { invalid: key };
    values[key] = v;
  }
  for (const [name, get] of Object.entries(BUILTINS)) if (!has(values[name])) values[name] = get(ctx) ?? null;
  return { values };
}

const truthy = (v) => v === true || ['true', 'yes', 'oo', '1'].includes(String(v ?? '').toLowerCase());
/** A step's "when": a template that has a value (not false/no/0), or { business_types } or { not }. */
function passes(cond, scope) {
  if (cond == null) return true;
  if (typeof cond === 'string') {
    const v = fill(cond, scope);
    return has(v) && v !== false && !['false', 'no', 'hindi', '0'].includes(String(v).toLowerCase());
  }
  if (isObject(cond)) {
    if (cond.business_types) return cond.business_types.includes(businessTypeForTenant());
    if (cond.not) return !passes(cond.not, scope);
  }
  return true;
}

function query(params, scope) {
  const entries = Object.entries(params || {}).map(([k, t]) => [k, fill(t, scope)]).filter(([, v]) => has(v));
  return entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&');
}

async function runSteps(def, values, ctx, { secret, connections }) {
  const cfg = def.config;
  const scope = { args: values, steps: {}, ...values };
  const conn = connections[cfg.connection];
  for (const step of cfg.steps) {
    if (step.use === 'pos_customer') {
      scope.steps[step.as] = RUNNERS.pos_customer ? await RUNNERS.pos_customer(ctx, values) : null;
      continue;
    }
    if (step.when !== undefined && !passes(step.when, scope)) { scope.steps[step.as] = null; continue; }
    const usedArgs = new Set(placeholderNames(step.path).map((r) => r.replace(/^args\./, '')));
    let path = fill(step.path, scope, { encode: encodeURIComponent });
    let body = step.body !== undefined ? fill(step.body, scope) : undefined;
    let qs = step.query ? query(step.query, scope) : '';
    if (step.send_args) {
      // An owner tool from before steps sends the inputs it did not put in the path.
      const rest = Object.fromEntries(Object.entries(values).filter(([k, v]) => k in def.inputs.properties && !usedArgs.has(k) && v != null));
      if (step.method === 'GET') {
        const extra = new URLSearchParams(Object.entries(rest).map(([k, v]) => [k, String(v)])).toString();
        qs = [qs, extra].filter(Boolean).join('&');
      } else body = { ...(isObject(body) ? body : {}), ...rest };
    }
    if (qs) path += (path.includes('?') ? '&' : '?') + qs;
    const t0 = Date.now();
    try {
      let data;
      if (cfg.connection === 'pos') {
        data = await conn.request(step.method, path, body);
      } else {
        const headers = { ...(cfg.headers || {}) };
        if (secret) headers[cfg.secret_header] = secret;
        const url = `${cfg.base_url}${path}`;
        data = await conn.request(step.method, url, body, headers);
        traceStep('http', { method: step.method, url: `${new URL(url).origin}${new URL(url).pathname}`, ms: Date.now() - t0 });
      }
      scope.steps[step.as] = step.result ? dig(data, step.result) : data;
    } catch (e) {
      if (cfg.connection === 'http') traceStep('http', { method: step.method, url: cfg.base_url, ms: Date.now() - t0, error: e?.message || String(e) });
      if (step.optional) { scope.steps[step.as] = null; continue; }
      throw e;
    }
  }
  return scope;
}

/** Rows as the output asks: where (on the source rows), fields, keep (on the result), match, limit. */
function rowsOf(output, scope) {
  let rows = fill(output.from || `{{steps.${Object.keys(scope.steps).pop()}}}`, scope);
  if (isObject(rows) && !Array.isArray(rows) && output.list) rows = dig(rows, output.list);
  rows = Array.isArray(rows) ? rows : [];
  const test = (row, conds) => (conds || []).every((c) => {
    const want = c.value !== undefined ? fill(c.value, { ...scope, row }) : undefined;
    if (c.value !== undefined && !has(want)) return true; // a filter on an input not given is skipped
    if (c.if_arg !== undefined && !truthy(scope.args[c.if_arg])) return true;
    const v = dig(row, c.field);
    if (c.is === 'empty') return !has(v);
    if (c.is === 'set') return has(v);
    if (c.is === 'true') return !!v;
    if (c.is === 'false') return !v;
    if (c.contains !== undefined || c.op === 'contains') return String(v ?? '').toLowerCase().includes(String(want ?? fill(c.contains, scope) ?? '').toLowerCase());
    return String(v ?? '') === String(want ?? '');
  });
  rows = rows.filter((r) => test(r, output.where));
  if (output.fields) rows = rows.map((r) => shapeFields(output.fields, r, scope));
  rows = rows.filter((r) => test(r, output.keep));
  if (output.match) {
    const words = String(fill(output.match, scope) || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length) rows = rows.filter((r) => words.every((w) => JSON.stringify(Object.values(r)).toLowerCase().includes(w)));
  }
  return rows;
}

/** { out: 'path' | ['a','b'] | { path, as, equals, default, fields, limit } | '{{template}}' } over one row. */
function shapeFields(fields, row, scope) {
  const out = {};
  for (const [key, spec] of Object.entries(fields)) {
    if (typeof spec === 'string' && spec.includes('{{')) { out[key] = fill(spec, { ...scope, row, ...row }); continue; }
    const s = typeof spec === 'string' || Array.isArray(spec) ? { path: spec } : (spec || {});
    if ('value' in s) { out[key] = s.value; continue; }
    const paths = Array.isArray(s.path) ? s.path : [s.path];
    let v;
    for (const p of paths) { v = dig(row, p); if (s.coalesce === 'defined' ? v !== undefined : has(v)) break; }
    if (s.equals !== undefined) v = v === s.equals;
    if (s.fields) v = (Array.isArray(v) ? v : []).slice(0, s.limit || 50).map((r) => shapeFields(s.fields, r, scope));
    if (s.as) v = FILTERS[s.as] ? FILTERS[s.as](v) : v;
    if (v === undefined || (v === '' && 'default' in s)) v = 'default' in s ? s.default : null;
    out[key] = v;
  }
  return out;
}

function shapeOutput(output, scope) {
  if (output.object) {
    const src = fill(output.from, scope) || {};
    const data = { ...shapeFields(output.object, src, scope), ...(output.extra || {}) };
    return { ok: true, message: output.message ? fill(output.message, { ...scope, ...src, row: src, data }) : 'Done.', data };
  }
  const rows = rowsOf(output, scope);
  const limit = Number(output.limit) || 50;
  const data = { total: rows.length, [output.as || 'rows']: rows.slice(0, limit), ...(output.extra || {}) };
  if (output.total === false) delete data.total;
  let message = 'Done.';
  const m = output.message;
  if (isObject(m)) {
    message = rows.length
      ? rows.slice(0, m.limit || 10).map((r) => fill(m.each, { ...scope, row: r, ...r })).join(m.join ?? '; ')
      : (m.empty || 'Nothing found.');
  } else if (typeof m === 'string') message = fill(m, { ...scope, data, total: rows.length });
  return { ok: true, message, data };
}

/** Turns a POS refusal into a result the composer can explain. */
function posFailure(e, def) {
  const denied = e.status === 403;
  const what = `Could not run ${def.name}`;
  return {
    ok: false,
    message: denied && !ACCOUNT_CODES.has(e.code) ? `${what}: the assistant's POS account is not allowed to do this.` : `${what}: ${e.message}`,
    data: { pos_error: e.code, status: e.status, details: e.details ?? null },
  };
}

/**
 * Run a definition once. Returns { ok, message, data, error? } and never throws for a tool's own
 * failure (a missing input, a refused call): the agent explains those to the customer.
 */
export async function runDefinition(def, { args = {}, ctx = {}, secret = null, connections = CONNECTIONS } = {}) {
  const { values, missing, invalid } = valuesFor(def, args, ctx);
  if (missing) return { ok: false, message: `Missing ${missing.replaceAll('_', ' ')}. Ask the customer for it.`, data: null, error: `missing argument ${missing}` };
  if (invalid) return { ok: false, message: `The ${invalid.replaceAll('_', ' ')} given is not valid.`, data: null, error: `invalid argument ${invalid}` };
  try {
    if (def.kind === 'sql') {
      if (!SQL.run) throw new Error('SQL tools are not available on this server.');
      return await SQL.run(def, values, ctx);
    }
    if (def.kind === 'mcp' || def.kind === 'connector') {
      const run = RUNNERS[def.kind];
      if (!run) throw new Error(`${def.kind} tools are not available on this server.`);
      const payload = Object.fromEntries(Object.entries(values).filter(([k, v]) => k in def.inputs.properties && v != null));
      const data = await run(def, payload, { secret });
      if (Buffer.byteLength(JSON.stringify(data ?? null)) > LIMIT) throw new Error('Output too large');
      return { ok: true, message: def.kind === 'mcp' ? 'The MCP tool returned data.' : 'Connector returned data.', data };
    }
    const scope = def.config.steps.length ? await runSteps(def, values, ctx, { secret, connections }) : { args: values, steps: {}, ...values };
    if (def.config.transform) {
      const t = TRANSFORMS.get(def.config.transform);
      if (!t) throw new Error(`No transform named ${def.config.transform}.`);
      return await t.fn({ ...ctx, args: def.config.steps.length ? { ...(ctx.args || {}), ...values } : values, steps: scope.steps, definition: def });
    }
    if (def.config.output) return shapeOutput(def.config.output, scope);
    const last = Object.values(scope.steps).pop();
    if (Buffer.byteLength(JSON.stringify(last ?? null)) > LIMIT) throw new Error('The result is larger than 64 KB; set a result path.');
    return { ok: true, message: 'The API returned data.', data: last ?? null };
  } catch (e) {
    if (e instanceof PosError) return posFailure(e, def);
    if (e instanceof ToolDefinitionError) return { ok: false, message: e.message, data: null, error: e.message };
    const detail = String(e?.message || e).slice(0, 300);
    return { ok: false, message: def.kind === 'sql' ? 'The lookup could not be completed.' : 'The service could not be reached or returned an error.', data: null, error: detail };
  }
}

/* ── What the registry, Studio and the bundle read ─────────────── */

/**
 * The registry entry for a definition: what tools/index.js keeps and the pipeline calls.
 * `source` is default (shipped), custom (the Store's own) or default_edited (a Store's copy of a default).
 */
export function toolSpec(def, { secret = null, source = 'custom', connections = CONNECTIONS } = {}) {
  return Object.freeze({
    name: def.name,
    description: def.description,
    guidance: def.guidance,
    args: argsOf(def.inputs),
    required_args: def.inputs.required,
    inputs: def.inputs,
    mutating: def.effect === 'write',
    audience: def.audience,
    admin_only: def.audience === 'staff',
    business_types: def.business_types,
    cache_ttl_s: def.cache_ttl_s,
    saves: def.saves,
    preview: def.preview,
    endpoints: def.config.endpoints || (def.kind === 'api' ? def.config.steps.filter((s) => s.method).map((s) => `${s.method} ${s.path}`) : []),
    kind: def.kind,
    custom: source === 'custom' ? def.kind : undefined,
    source,
    definition: def,
    handler: (ctx = {}) => runDefinition(def, { args: ctx.args || {}, ctx, secret, connections }),
  });
}

/** A definition as a file: no secret, sorted keys a person can read. */
export function definitionFile(def) {
  const { format, name, description, guidance, inputs, effect, audience, business_types, cache_ttl_s, saves, preview, kind, config } = def;
  return { format, name, description, ...(guidance ? { guidance } : {}), inputs, effect, audience, business_types, cache_ttl_s, saves, preview, kind, config };
}

/** The export bundle for definitions. */
export function toolBundle(defs, { store = null } = {}) {
  return { format: BUNDLE_FORMAT, exported_at: new Date().toISOString(), ...(store ? { store } : {}), tools: defs.map(definitionFile) };
}

/** The tools in a bundle (or one definition file), each checked. Problems are listed, not thrown. */
export function readBundle(input, opts = {}) {
  const list = isObject(input) && Array.isArray(input.tools) ? input.tools : (isObject(input) && input.name ? [input] : null);
  if (!list) return { tools: [], problems: [{ name: null, problem: `Not a tool bundle (${BUNDLE_FORMAT}) or a tool file (${TOOL_FORMAT}).` }] };
  const tools = []; const problems = [];
  for (const raw of list) {
    try { tools.push(normalizeDefinition(raw, opts)); } catch (e) {
      if (!(e instanceof ToolDefinitionError)) throw e;
      problems.push({ name: raw?.name || null, problem: e.message });
    }
  }
  return { tools, problems };
}
