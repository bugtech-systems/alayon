// Custom tools for the open store (owners and managers write; see ADMIN_WRITES).
//   GET    /custom-tools                 tools (secrets never returned), admin connectors, SQL tables
//   PUT    /custom-tools/:name           save a connector tool, or an owner-written API or SQL tool
//   POST   /custom-tools/test            run a draft definition once with sample arguments
//   POST   /custom-tools/generate        draft a tool (SQL or API) from a plain request
//   DELETE /custom-tools/:name
// An intent must list the tool (Intents › Tools) before the agent can call it.
import { Router } from 'express';
import { z } from 'zod';
import { one, q } from '../db.js';
import { connectorCatalog, runOwnTool, sqlCatalog, validateDefinition, ToolDefinitionError, definitionFromRow, sharedTransforms } from '../tools/custom.js';
import { saveTool, checkForStore } from '../tools/catalog.js';
import { definitionFile, TEMPLATE_FILTERS, TOOL_FORMAT } from '../tools/definition.js';
import { generateTool } from '../tools/generate.js';

export const customToolsRouter = Router();
const NAME = /^custom\.[a-z][a-z0-9_]{1,62}$/;
const Body = z.object({
  name: z.string().regex(NAME),
  kind: z.enum(['connector', 'api', 'sql', 'mcp']).default('connector'),
  connector: z.string().min(1).max(100).optional().nullable(),
  description: z.string().trim().min(1).max(500),
  config: z.record(z.string(), z.unknown()).optional(),
  // The shared fields of a definition (tools/definition.js); left out, they come from config as before.
  format: z.literal(TOOL_FORMAT).optional(),
  guidance: z.string().max(1000).optional().nullable(),
  inputs: z.record(z.string(), z.unknown()).optional(),
  effect: z.enum(['read', 'write']).optional(),
  audience: z.enum(['everyone', 'staff']).optional(),
  business_types: z.array(z.string()).optional().nullable(),
  cache_ttl_s: z.number().min(0).max(3600).optional(),
  saves: z.record(z.string(), z.string()).optional(),
  preview: z.string().max(100).optional().nullable(),
  // undefined keeps the saved secret, null or '' clears it.
  secret: z.string().max(2000).optional().nullable(),
}).strict();
const TestBody = z.object({
  name: z.string().regex(NAME).optional(),
  kind: z.enum(['api', 'sql', 'mcp']),
  config: z.record(z.string(), z.unknown()),
  description: z.string().max(500).optional(),
  inputs: z.record(z.string(), z.unknown()).optional(),
  effect: z.enum(['read', 'write']).optional(),
  secret: z.string().max(2000).optional().nullable(),
  args: z.record(z.string(), z.unknown()).default({}),
  customer_phone: z.string().max(40).optional(),
}).strict();

const PUBLIC_COLUMNS = 'name, kind, connector, description, config, spec, base_tool, (secret IS NOT NULL AND secret <> \'\') AS has_secret, updated_at';

/** A saved row with its definition (or the problem that stops it loading). */
function withDefinition(row) {
  try { return { ...row, definition: definitionFile(definitionFromRow(row)), problem: null }; } catch (e) {
    return { ...row, definition: null, problem: e instanceof ToolDefinitionError ? e.message : String(e.message || e) };
  }
}

function definitionError(res, e) {
  if (e instanceof ToolDefinitionError) return res.status(400).json({ ok: false, error: e.message });
  throw e;
}

customToolsRouter.get('/custom-tools', async (_req, res) => {
  const [tools, tables] = await Promise.all([
    q(`SELECT ${PUBLIC_COLUMNS} FROM ai_custom_tools WHERE base_tool IS NULL ORDER BY name`),
    sqlCatalog().catch(() => []),
  ]);
  res.json({ tools: tools.map(withDefinition), connectors: connectorCatalog(), sql_tables: tables, transforms: sharedTransforms(), filters: TEMPLATE_FILTERS });
});

customToolsRouter.put('/custom-tools/:name', async (req, res) => {
  const { secret, ...tool } = Body.parse({ ...req.body, name: req.params.name });
  try {
    const saved = await saveTool(tool, { secret, by: req.user?.username || req.user?.sub || null });
    res.json({ ok: true, tool: withDefinition(saved) });
  } catch (e) { return definitionError(res, e); }
});

customToolsRouter.post('/custom-tools/test', async (req, res) => {
  const body = TestBody.parse(req.body);
  let def;
  try {
    // A definition (inputs, steps) is checked as one; a config from before is checked as it was.
    def = body.inputs || body.config.steps || body.kind === 'mcp'
      ? checkForStore({ name: body.name || 'custom.draft', kind: body.kind, description: body.description || 'draft', inputs: body.inputs, effect: body.effect, config: body.config }).def
      : validateDefinition(body.kind, body.config);
  } catch (e) { return definitionError(res, e); }
  let secret = body.secret || null;
  if (body.secret === undefined && body.name) {
    secret = (await one('SELECT secret FROM ai_custom_tools WHERE name = $1', [body.name]))?.secret || null;
  }
  const started = Date.now();
  const result = await runOwnTool(body.kind, def, { args: body.args, secret, ctx: { contactNumber: body.customer_phone || null } });
  res.json({ ...result, ms: Date.now() - started });
});

const GenerateBody = z.object({ request: z.string().trim().min(8).max(1000), kind: z.enum(['api', 'sql']).optional() }).strict();

customToolsRouter.post('/custom-tools/generate', async (req, res) => {
  const body = GenerateBody.parse(req.body);
  try {
    const out = await generateTool(body.request, { kind: body.kind || null });
    if (!out.draft) return res.status(422).json({ ok: false, error: out.error, model: out.model });
    res.json({ ok: true, ...out });
  } catch (e) {
    res.status(502).json({ ok: false, error: `The model could not draft the tool: ${e.message}` });
  }
});

customToolsRouter.delete('/custom-tools/:name', async (req, res) => {
  const name = String(req.params.name);
  if (!NAME.test(name)) return res.status(400).json({ error: 'invalid tool name' });
  const gone = await one('DELETE FROM ai_custom_tools WHERE name = $1 RETURNING name', [name]);
  if (!gone) return res.status(404).json({ error: 'custom tool not found' });
  res.json({ ok: true, removed: gone.name });
});
