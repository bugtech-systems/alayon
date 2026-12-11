// A Store's tools as definitions (tools/catalog.js, migration m022): a custom tool saved from its
// definition, the Store's own copy of a default tool running instead of the shipped one, Reset,
// and export then import into another Store with a preview first.
// Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_tool_catalog';
const T2 = 'tnt_tool_catalog_2';

let admin; let db; let catalog; let tools; let custom;

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  for (const t of [T, T2]) {
    await admin.query(`INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1,$1,0,0) ON CONFLICT DO NOTHING`, [t]);
    await admin.query(`DELETE FROM ai_custom_tools WHERE tenant_id = $1`, [t]);
    await admin.query(`DELETE FROM ai_tool_settings WHERE tenant_id = $1`, [t]);
  }
  db = await import('../src/db.js');
  catalog = await import('../src/tools/catalog.js');
  tools = await import('../src/tools/index.js');
  custom = await import('../src/tools/custom.js');
});

after(async () => {
  if (skip) return;
  for (const t of [T, T2]) {
    await admin.query(`DELETE FROM ai_custom_tools WHERE tenant_id = $1`, [t]).catch(() => {});
    await admin.query(`DELETE FROM ai_tool_settings WHERE tenant_id = $1`, [t]).catch(() => {});
    await admin.query(`DELETE FROM tenants WHERE id = $1`, [t]).catch(() => {});
  }
  await admin.end();
  await db.pool.end();
  const { closeRedis } = await import('../src/runtime/redis.js');
  await closeRedis();
  setTimeout(() => process.exit(0), 100).unref();
});

const inStore = (fn, tenant = T) => db.withTenant(tenant, () => custom.withCustomTools(fn));

const POINTS = {
  format: 'alayon.tool/1', name: 'custom.points', kind: 'api', description: 'Loyalty points for a card.',
  inputs: { type: 'object', properties: { card: { type: 'string' } }, required: ['card'] },
  effect: 'read', audience: 'everyone', cache_ttl_s: 60, saves: { points: 'points' },
  config: { connection: 'http', base_url: 'https://loyalty.example.com', steps: [{ method: 'GET', path: '/cards/{{args.card}}', as: 'card' }] },
};

test('a custom tool saved from its definition joins the Store\'s tools with its saves and cache', { skip }, async () => {
  const saved = await db.withTenant(T, () => catalog.saveTool(POINTS, { secret: 'Bearer s', by: 'owner' }));
  assert.deepEqual([saved.name, saved.base_tool, saved.has_secret], ['custom.points', null, true]);
  const spec = await inStore(() => tools.getTool('custom.points'));
  assert.deepEqual([spec.cache_ttl_s, spec.saves, spec.requires], [60, { points: 'points' }, ['card']]);
  await assert.rejects(db.withTenant(T, () => catalog.saveTool({ ...POINTS, name: 'points' })), /custom\.<name>/);
  await assert.rejects(db.withTenant(T, () => catalog.saveTool({ ...POINTS, config: { connection: 'pos', steps: [], transform: 'order_history' } })), /Only a default tool runs a transform/);
});

test('the Store\'s copy of a default tool runs instead of the shipped one; Reset brings it back', { skip }, async () => {
  const shipped = await inStore(() => tools.getTool('staff_lists'));
  const copy = { ...JSON.parse(JSON.stringify((await import('../src/tools/defaults.js')).shippedDefinition('staff_lists'))), description: 'Who works here, and who is on shift.', cache_ttl_s: 30 };
  const row = await db.withTenant(T, () => catalog.saveTool(copy, { by: 'owner' }));
  assert.equal(row.base_tool, 'staff_lists');
  const edited = await inStore(() => tools.getTool('staff_lists'));
  assert.deepEqual([edited.description, edited.cache_ttl_s, edited.source], ['Who works here, and who is on shift.', 30, 'default_edited']);
  const listed = await inStore(() => tools.defaultToolsForStore().find((t) => t.shipped.name === 'staff_lists'));
  assert.equal(listed.edited, true);
  assert.equal((await inStore(() => tools.getTool('staff_lists'), T2)).description, shipped.description, 'another Store keeps the shipped tool');

  assert.equal(await db.withTenant(T, () => catalog.resetDefault('staff_lists')), true);
  assert.equal((await inStore(() => tools.getTool('staff_lists'))).description, shipped.description);
});

test('export, then import into another Store: a preview first, then the tools', { skip }, async () => {
  const bundle = await db.withTenant(T, () => catalog.exportTools(['custom.points', 'staff_lists']));
  assert.deepEqual(bundle.tools.map((t) => t.name), ['staff_lists', 'custom.points']);
  assert.ok(!JSON.stringify(bundle).includes('Bearer s'), 'the secret stays behind');

  const withBad = { ...bundle, tools: [...bundle.tools, { name: 'custom.broken', kind: 'sql', description: 'x', config: { query: 'DELETE FROM "Customer"' } }] };
  const preview = await db.withTenant(T2, () => catalog.importTools(withBad, { dryRun: true }));
  assert.deepEqual(preview.tools.map((t) => [t.name, t.action]), [['staff_lists', 'same'], ['custom.points', 'create'], ['custom.broken', 'skip']]);
  assert.match(preview.tools[2].problems[0], /SELECT/);
  assert.equal((await admin.query(`SELECT count(*)::int AS n FROM ai_custom_tools WHERE tenant_id = $1`, [T2])).rows[0].n, 0, 'a preview writes nothing');

  const done = await db.withTenant(T2, () => catalog.importTools(withBad, { dryRun: false, by: 'owner' }));
  assert.equal(done.written, 1);
  const spec = await inStore(() => tools.getTool('custom.points'), T2);
  assert.deepEqual([spec.description, spec.saves], [POINTS.description, { points: 'points' }]);
  const again = await db.withTenant(T2, () => catalog.importTools(bundle, { dryRun: true }));
  assert.equal(again.tools.find((t) => t.name === 'custom.points').action, 'same');
});
