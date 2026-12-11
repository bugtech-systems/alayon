// Per-store settings for the default tools (migration m018): an owner rewrites a default tool's
// description and guidance, removes it and puts it back; the agent's tool list, runTool and
// the composer's prompt all follow. Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_tool_settings';
const TOOL = 'test_default_menu';

let admin; let db; let tools; let custom; let compose; let server; let base; let signJwt;

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  process.env.JWT_SECRET ||= 'tool-settings-test-secret-'.padEnd(48, 's');
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:9';
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1,$1,0,0) ON CONFLICT DO NOTHING`, [T]);
  await admin.query(`DELETE FROM ai_tool_settings WHERE tenant_id = $1`, [T]);
  db = await import('../src/db.js');
  ({ signJwt } = await import('../src/auth/tokens.js'));
  const { createApp } = await import('../src/app.js');
  tools = await import('../src/tools/index.js');
  custom = await import('../src/tools/custom.js');
  compose = await import('../src/langchain/compose.js');
  tools.register({
    name: TOOL, description: 'List the menu with prices.', mutating: false, args: {}, source: 'default',
    async handler() { return { ok: true, message: '1 item.', data: { products: [{ name: 'Adobo', price_display: 'PHP 120.00' }] } }; },
  });
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  server?.close();
  await admin.query(`DELETE FROM ai_tool_settings WHERE tenant_id = $1`, [T]).catch(() => {});
  await admin.query(`DELETE FROM ai_tool_audit WHERE tenant_id = $1`, [T]).catch(() => {});
  await admin.end();
  await db.pool.end();
  const { closeRedis } = await import('../src/runtime/redis.js');
  await closeRedis();
  setTimeout(() => process.exit(0), 100).unref();
});

const call = async (path, { method = 'GET', body, role = 'owner' } = {}) => {
  const res = await fetch(`${base}/api${path}`, {
    method, headers: { authorization: `Bearer ${signJwt({ sub: `u_${role}`, role, tenant_id: T, username: role })}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};
/** Run as a turn does: in the store, with its custom tools and default tool settings loaded. */
const inStore = (fn) => db.withTenant(T, () => custom.withCustomTools(fn));
const listed = async () => (await call('/tools')).body.tools.map((t) => t.name);

test('an owner rewrites a default tool; the agent and the composer read the new wording', { skip }, async () => {
  const before = (await call('/tools/defaults')).body.tools.find((t) => t.name === TOOL);
  assert.deepEqual([before.enabled, before.customized, before.description], [true, false, 'List the menu with prices.']);

  const saved = await call(`/tools/defaults/${TOOL}`, { method: 'PUT', body: { description: 'Our full menu and today\'s prices.', guidance: 'Name at most three dishes, cheapest first.' } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.tool.customized, true);
  assert.equal(saved.body.tool.shipped_description, 'List the menu with prices.');

  const spec = await inStore(() => tools.getTool(TOOL));
  assert.equal(spec.description, 'Our full menu and today\'s prices.');
  assert.equal(spec.guidance, 'Name at most three dishes, cheapest first.');
  assert.equal((await call('/tools')).body.tools.find((t) => t.name === TOOL).description, 'Our full menu and today\'s prices.');

  let prompt = '';
  await inStore(() => compose.composeTurn({
    userText: 'Ano menu?', intent: { name: 'menu', slot_schema: [] }, session: {}, mergedSlots: {}, missingSlots: [], slotSchema: [],
    action: 'respond', promoted: [], knowledge: [], examples: [], settings: {}, overrides: { model: 'test' },
    toolResult: { tool: TOOL, ok: true, message: '1 item.', data: { products: [{ name: 'Adobo', price_display: 'PHP 120.00' }] } },
    generate: async (a) => { prompt = a.prompt; return { text: 'Adobo po, PHP 120.00.' }; },
  }));
  assert.match(prompt, /store guidance: Name at most three dishes, cheapest first\./);
  assert.match(prompt, /- Adobo, price: PHP 120\.00/);
});

test('a removed default tool is gone for the store and comes back on restore', { skip }, async () => {
  assert.equal((await call(`/tools/defaults/${TOOL}`, { method: 'PUT', body: { enabled: false } })).status, 200);
  assert.ok(!(await listed()).includes(TOOL), 'not offered to the agent or intents');
  const removed = (await call('/tools/defaults')).body.tools.find((t) => t.name === TOOL);
  assert.equal(removed.enabled, false, 'Studio still lists it so it can be restored');
  assert.equal(removed.guidance, 'Name at most three dishes, cheapest first.', 'the rewrite is kept while it is off');
  const run = await inStore(() => tools.runTool(TOOL, { args: {}, session: null }));
  assert.deepEqual([run.ok, run.error], [false, 'tool_removed']);
  assert.equal(await inStore(() => tools.toolsCatalog().some((t) => t.name === TOOL)), false);

  const reset = await call(`/tools/defaults/${TOOL}`, { method: 'DELETE' });
  assert.deepEqual([reset.status, reset.body.tool.enabled, reset.body.tool.customized], [200, true, false]);
  assert.ok((await listed()).includes(TOOL));
  assert.equal((await inStore(() => tools.runTool(TOOL, { args: {}, session: null }))).ok, true);
  const { rows } = await admin.query(`SELECT 1 FROM ai_tool_settings WHERE tenant_id = $1`, [T]);
  assert.equal(rows.length, 0, 'the shipped tool needs no row');
});

test('only an owner or manager changes default tools; bad input is refused', { skip }, async () => {
  assert.equal((await call(`/tools/defaults/${TOOL}`, { method: 'PUT', body: { enabled: false }, role: 'staff' })).status, 403);
  assert.equal((await call(`/tools/defaults/${TOOL}`, { method: 'PUT', body: { enabled: 'no' } })).status, 400);
  assert.equal((await call(`/tools/defaults/${TOOL}`, { method: 'PUT', body: { description: 'x'.repeat(601) } })).status, 400);
  assert.equal((await call('/tools/defaults/not_a_tool', { method: 'PUT', body: { enabled: false } })).status, 404);
  assert.equal((await call('/tools/registry')).status, 200, 'the registry route is reachable again');
});
