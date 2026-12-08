import { Router } from 'express';
import { z } from 'zod';
import { one, q } from '../db.js';
import { connectorCatalog } from '../tools/custom.js';

export const customToolsRouter = Router();
const Body = z.object({
  name: z.string().regex(/^custom\.[a-z][a-z0-9_]{1,62}$/),
  connector: z.string().min(1).max(100),
  description: z.string().trim().min(1).max(500),
}).strict();

customToolsRouter.get('/custom-tools', async (_req, res) => {
  const tools = await q('SELECT name, connector, description FROM ai_custom_tools ORDER BY name');
  res.json({ tools, connectors: connectorCatalog() });
});

customToolsRouter.put('/custom-tools/:name', async (req, res) => {
  const tool = Body.parse({ ...req.body, name: req.params.name });
  if (!connectorCatalog().some(({ id }) => id === tool.connector)) {
    return res.status(400).json({ error: 'Connector is not configured for this store' });
  }
  const saved = await one(
    `INSERT INTO ai_custom_tools (name, connector, description) VALUES ($1,$2,$3)
     ON CONFLICT (tenant_id, name) DO UPDATE SET connector = EXCLUDED.connector, description = EXCLUDED.description
     RETURNING name, connector, description`, [tool.name, tool.connector, tool.description],
  );
  res.json({ tool: saved });
});

customToolsRouter.delete('/custom-tools/:name', async (req, res) => {
  const name = String(req.params.name);
  if (!/^custom\.[a-z][a-z0-9_]{1,62}$/.test(name)) return res.status(400).json({ error: 'invalid tool name' });
  const gone = await one('DELETE FROM ai_custom_tools WHERE name = $1 RETURNING name', [name]);
  if (!gone) return res.status(404).json({ error: 'custom tool not found' });
  res.json({ ok: true, removed: gone.name });
});
