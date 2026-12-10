// Business-type templates against Postgres: an owner saves a store's setup as the
// template for its business type, and a new store of that type starts from it.
// Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL (api-test).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const SRC = 'pos_tpl-test-src';
const TPL = 'tpl_tpl_test_kiosk';
const NEW = 'pos_tpl-test-new';
const TENANTS = [SRC, TPL, NEW];
const TABLES = ['ai_procedure_steps', 'ai_procedures', 'ai_training', 'ai_intents', 'sms_templates', 'sms_settings', 'ai_settings', 'stores', 'tenant_users'];

let admin; let db; let server; let base; let signJwt; let tenants;

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  process.env.JWT_SECRET ||= 'template-test-secret-'.padEnd(48, 't');
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:9';
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`INSERT INTO tenants (id, name, settings, created_at, updated_at) VALUES ($1,'Kiosk test',$2,0,0) ON CONFLICT DO NOTHING`,
    [SRC, JSON.stringify({ pos_store_id: '11111111-1111-4111-8111-111111111111', pos_business_type: 'TPL_TEST_KIOSK' })]);
  await admin.query(`INSERT INTO ai_settings (id, tenant_id, train_mode, created_at, updated_at) VALUES ($1,$2,'guided',0,0) ON CONFLICT DO NOTHING`, [`set_${SRC}`, SRC]);
  await admin.query(`INSERT INTO ai_intents (id, tenant_id, name, scope, description, is_active, status, version, created_at, updated_at)
                     VALUES ('int_tpl_test', $1, 'kiosk_hours', 'general', 'Opening hours', TRUE, 'active', 1, 0, 0)`, [SRC]);
  for (const [role, user] of [['owner', 'u_tpl_owner'], ['trainer', 'u_tpl_trainer']]) {
    await admin.query(`INSERT INTO users (id, username, role, created_at, updated_at) VALUES ($1,$1,$2,0,0) ON CONFLICT DO NOTHING`, [user, role]);
    await admin.query(`INSERT INTO tenant_users (id, tenant_id, user_id, role, created_at, updated_at) VALUES ($1,$2,$3,$4,0,0) ON CONFLICT DO NOTHING`,
      [`tu_${user}`, SRC, user, role]);
  }
  db = await import('../src/db.js');
  tenants = await import('../src/pos/tenants.js');
  ({ signJwt } = await import('../src/auth/tokens.js'));
  const { createApp } = await import('../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  server?.close();
  for (const t of TENANTS) {
    for (const table of TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [t]).catch(() => {});
    await admin.query(`DELETE FROM tenants WHERE id = $1`, [t]);
  }
  await admin.query(`DELETE FROM users WHERE id IN ('u_tpl_owner','u_tpl_trainer')`);
  await admin.end();
  await db.pool.end();
  const { closeRedis } = await import('../src/runtime/redis.js');
  await closeRedis();
  setTimeout(() => process.exit(0), 100).unref();
});

const api = (p, { user = 'u_tpl_owner', role = 'owner', method = 'GET', body } = {}) => fetch(`${base}/api${p}`, {
  method,
  headers: { 'content-type': 'application/json', authorization: `Bearer ${signJwt({ sub: user, role, tenant_id: SRC, username: user })}` },
  body: body ? JSON.stringify(body) : undefined,
});

test('only an owner or manager of the store saves its template', { skip }, async () => {
  const r = await api('/stores/templates', { user: 'u_tpl_trainer', role: 'trainer', method: 'POST', body: { from_tenant: SRC } });
  assert.equal(r.status, 403);
});

test('a saved template holds the store setup; saving again needs replace', { skip }, async () => {
  const r = await api('/stores/templates', { method: 'POST', body: { from_tenant: SRC } });
  const out = await r.json();
  assert.equal(r.status, 200, JSON.stringify(out));
  assert.equal(out.tenant_id, TPL);
  assert.equal(out.counts.ai_intents, 1);
  assert.equal((await api('/stores/templates', { method: 'POST', body: { from_tenant: SRC } })).status, 409);

  await admin.query(`UPDATE ai_intents SET description = 'Opening hours and holidays' WHERE id = 'int_tpl_test'`);
  const again = await (await api('/stores/templates', { method: 'POST', body: { from_tenant: SRC, replace: true } })).json();
  assert.equal(again.replaced, true);
  const rows = (await admin.query(`SELECT description FROM ai_intents WHERE tenant_id = $1`, [TPL])).rows;
  assert.deepEqual(rows.map((x) => x.description), ['Opening hours and holidays'], 'replaced, not duplicated');

  const list = await (await api('/stores/templates')).json();
  assert.ok(list.templates.some((t) => t.tenant_id === TPL));
  assert.deepEqual(list.business_types, [{ business_type: 'TPL_TEST_KIOSK', template_tenant: TPL }]);
});

test('a new store takes its template settings and starts with only the general assistant', { skip }, async () => {
  assert.equal(await tenants.businessTemplateFor('TPL_TEST_KIOSK'), TPL);
  assert.equal(await tenants.businessTemplateFor('NO_SUCH_TYPE'), null);
  const out = await tenants.provisionTenantForStore({ id: '22222222-2222-4222-8222-222222222222', slug: 'tpl-test-new', name: 'New kiosk', type: 'TPL_TEST_KIOSK' });
  assert.equal(out.tenant_id, NEW);
  const t = (await admin.query(`SELECT settings FROM tenants WHERE id = $1`, [NEW])).rows[0];
  assert.equal(t.settings.template_tenant, TPL);
  const intents = (await admin.query(`SELECT name, description FROM ai_intents WHERE tenant_id = $1`, [NEW])).rows;
  assert.deepEqual(intents.map((i) => i.name), ['alayon_general_assistant'], 'no intents copied from the template');
  const settings = (await admin.query(`SELECT train_mode FROM ai_settings WHERE tenant_id = $1`, [NEW])).rows[0];
  assert.equal(settings.train_mode, 'guided');
});
