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
import { connectorCatalog, runOwnTool, sqlCatalog, validateDefinition, ToolDefinitionError } from '../tools/custom.js';
import { generateTool } from '../tools/generate.js';

export const customToolsRouter = Router();
const NAME = /^custom\.[a-z][a-z0-9_]{1,62}$/;
const Body = z.object({
  name: z.string().regex(NAME),
  kind: z.enum(['connector', 'api', 'sql']).default('connector'),
  connector: z.string().min(1).max(100).optional().nullable(),
  description: z.string().trim().min(1).max(500),
  config: z.record(z.string(), z.unknown()).optional(),
  // undefined keeps the saved secret, null or '' clears it.
  secret: z.string().max(2000).optional().nullable(),
}).strict();
const TestBody = z.object({
  name: z.string().regex(NAME).optional(),
  kind: z.enum(['api', 'sql']),
  config: z.record(z.string(), z.unknown()),
  secret: z.string().max(2000).optional().nullable(),
  args: z.record(z.string(), z.unknown()).default({}),
  customer_phone: z.string().max(40).optional(),
}).strict();

const PUBLIC_COLUMNS = 'name, kind, connector, description, config, (secret IS NOT NULL AND secret <> \'\') AS has_secret, updated_at';

function definitionError(res, e) {
  if (e instanceof ToolDefinitionError) return res.status(400).json({ ok: false, error: e.message });
  throw e;
}

customToolsRouter.get('/custom-tools', async (_req, res) => {
  const [tools, tables] = await Promise.all([
    q(`SELECT ${PUBLIC_COLUMNS} FROM ai_custom_tools ORDER BY name`),
    sqlCatalog().catch(() => []),
  ]);
  res.json({ tools, connectors: connectorCatalog(), sql_tables: tables });
});

customToolsRouter.put('/custom-tools/:name', async (req, res) => {
  const tool = Body.parse({ ...req.body, name: req.params.name });
  let config = {};
  let connector = null;
  if (tool.kind === 'connector') {
    if (!tool.connector || !connectorCatalog().some(({ id }) => id === tool.connector)) {
      return res.status(400).json({ ok: false, error: 'Connector is not configured for this store' });
    }
    connector = tool.connector;
  } else {
    try { config = validateDefinition(tool.kind, tool.config); } catch (e) { return definitionError(res, e); }
  }
  const keepSecret = tool.secret === undefined;
  const saved = await one(
    `INSERT INTO ai_custom_tools (name, kind, connector, description, config, secret, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (tenant_id, name) DO UPDATE SET kind = EXCLUDED.kind, connector = EXCLUDED.connector,
       description = EXCLUDED.description, config = EXCLUDED.config, updated_at = EXCLUDED.updated_at,
       secret = CASE WHEN $8 THEN ai_custom_tools.secret ELSE EXCLUDED.secret END
     RETURNING ${PUBLIC_COLUMNS}`,
    [tool.name, tool.kind, connector, tool.description, JSON.stringify(config), keepSecret ? null : (tool.secret || null), Date.now(), keepSecret],
  );
  res.json({ ok: true, tool: saved });
});

customToolsRouter.post('/custom-tools/test', async (req, res) => {
  const body = TestBody.parse(req.body);
  let def;
  try { def = validateDefinition(body.kind, body.config); } catch (e) { return definitionError(res, e); }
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
