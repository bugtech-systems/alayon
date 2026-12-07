// src/mcp/server.js
// The tool registry as an MCP server (TS SDK v2, stateless 2026-07-28 spec).
// Mounted at /mcp on the API. The caller's login token decides the tenant and
// which tools are listed; no tool schema accepts tenant_id.
import { z } from 'zod';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { listToolSpecs, getTool, isWriteTool } from '../tools/index.js';
import { guardedCall, GuardError, WRITE_ROLES } from '../tools/guard.js';
import { log } from '../logger.js';

const DESTRUCTIVE = /(void|delete|refund|cancel|archive|stop|merge)/i;

function fieldFor(def = {}) {
  switch (def.type) {
    case 'integer':
    case 'number': return z.number();
    case 'boolean': return z.boolean();
    case 'array': return z.array(z.any());
    case 'object': return z.record(z.string(), z.any());
    default: return z.string();
  }
}

function inputSchemaFor(spec, write) {
  const shape = {};
  const params = spec.parameters || { properties: {}, required: [] };
  for (const [key, def] of Object.entries(params.properties || {})) {
    if (key === 'tenant_id') continue;
    const f = fieldFor(def);
    shape[key] = (params.required || []).includes(key) ? f : f.optional();
  }
  if (write) {
    shape.confirm_token = z.string().optional().describe('From the preview call. Leave out to get a preview.');
    shape.idempotency_key = z.string().optional().describe('Required with confirm_token. Reuse it when retrying the same commit.');
    shape.confirm_text = z.string().optional().describe('For voids, refunds, cancels and deletes: retype the record code the preview names.');
  }
  return z.object(shape).passthrough();
}

const asResult = (payload, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(payload) }],
  structuredContent: payload,
  ...(isError ? { isError: true } : {}),
});

/** One McpServer per request, with only the tools this caller's role may use. */
export function buildServer(actor) {
  const server = new McpServer({ name: 'alayon-pos-tools', version: '1.0.0' });
  const canWrite = WRITE_ROLES.has(actor.role);
  for (const t of listToolSpecs()) {
    const spec = getTool(t.name) || t;
    const write = isWriteTool(t.name);
    if (write && !canWrite) continue;
    // Learning tools write drafts only; trainers and admins may use them, cashiers may not.
    if (t.learning && actor.role === 'cashier') continue;
    server.registerTool(t.name, {
      description: [spec.description || t.name,
        write ? 'Makes a change: the first call returns a preview and a confirm_token; call again with confirm_token and idempotency_key to commit.' : null]
        .filter(Boolean).join(' '),
      inputSchema: inputSchemaFor(spec, write),
      annotations: {
        readOnlyHint: !write,
        destructiveHint: write && DESTRUCTIVE.test(t.name),
        idempotentHint: !write,
        openWorldHint: false,
      },
    }, async (input) => {
      try {
        return asResult(await guardedCall({ tool: t.name, input, actor, channel: 'mcp' }));
      } catch (e) {
        if (e instanceof GuardError) return asResult({ ok: false, error: { code: e.code, message: e.message } }, true);
        log.error('[mcp] tool failed', t.name, e?.message);
        return asResult({ ok: false, error: { code: 'tool_exception', message: 'the tool failed' } }, true);
      }
    });
  }
  return server;
}

/**
 * Express handler for /mcp. Expects requireAuth + tenantContext to have run,
 * so req.user is set and every query runs in the caller's tenant.
 */
export function mcpExpressHandler() {
  const handler = createMcpHandler((ctx) => buildServer(ctx.authInfo?.extra?.actor), {
    legacy: 'stateless',
    onerror: (e) => log.warn('[mcp]', e?.message),
  });
  const node = toNodeHandler(handler, { onerror: (e) => log.error('[mcp] adapter', e?.message) });
  return (req, res) => {
    const u = req.user;
    if (!u || u.role === 'service' || !['owner', 'manager', 'trainer', 'cashier'].includes(u.role)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    req.auth = { token: 'verified', clientId: u.id, scopes: [u.role], extra: { actor: { id: u.id, role: u.role } } };
    return node(req, res, req.body);
  };
}
