import pg from 'pg';
import { currentTenant, q } from '../db.js';
import { withToolSpecs } from './index.js';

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
  const connectors = new Map(configuredConnectors());
  if (!connectors.size) return fn();
  const tools = await q('SELECT name, connector, description FROM ai_custom_tools');
  const specs = tools.flatMap((tool) => {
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
