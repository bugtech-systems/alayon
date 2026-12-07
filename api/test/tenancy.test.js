// Cross-tenant isolation tests. They need a migrated Postgres:
//   TEST_ADMIN_DATABASE_URL  owner/superuser connection (seeds data)
//   TEST_DATABASE_URL        connection as alayon_app (what the API uses)
// Skipped when either is unset.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;

const A = 'tnt_test_a';
const B = 'tnt_test_b';
const PW = 'correct-horse-battery';
let admin; let server; let base; let hashPassword;
const T = Date.now();

const TENANT_TABLES = [
  'customers', 'addresses', 'products', 'inventory', 'jug_movements', 'orders', 'order_items',
  'payments', 'customer_water_profiles', 'sms_conversations', 'sms_messages', 'sms_templates',
  'sms_settings', 'user_location', 'audit_logs', 'ai_settings', 'ai_intents', 'ai_training',
  'ai_sessions', 'ai_messages', 'session_events', 'stores', 'tenant_users',
];

async function seedTenant(id, label) {
  await admin.query(`INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1,$2,$3,$3) ON CONFLICT DO NOTHING`, [id, label, T]);
  await admin.query(`INSERT INTO ai_settings (id, tenant_id, created_at, updated_at, metadata) VALUES ($1,$2,$3,$3,$4) ON CONFLICT DO NOTHING`,
    [`set_${id}`, id, T, JSON.stringify({ label })]);
  await admin.query(`INSERT INTO sms_settings (id, tenant_id, auto_reply_message, created_at, updated_at) VALUES ($1,$2,$3,$4,$4) ON CONFLICT DO NOTHING`,
    [`sms_${id}`, id, `reply ${label}`, T]);
  await admin.query(`INSERT INTO ai_intents (id, tenant_id, name, scope, created_at, updated_at) VALUES ($1,$2,'shared_name',$3,$4,$4) ON CONFLICT DO NOTHING`,
    [`int_${id}`, id, `scope_${label}`, T]);
  await admin.query(`INSERT INTO customers (id, tenant_id, first_name, phone, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$5) ON CONFLICT DO NOTHING`,
    [`cus_${id}`, id, `Cust ${label}`, `0917000000${label === 'A' ? 1 : 2}`, T]);
  const hash = await hashPassword(PW);
  await admin.query(`INSERT INTO users (id, username, role, password_hash, created_at, updated_at) VALUES ($1,$2,'owner',$3,$4,$4) ON CONFLICT (id) DO UPDATE SET password_hash = EXCLUDED.password_hash`,
    [`usr_${id}`, `owner_${id}`, hash, T]);
  await admin.query(`INSERT INTO tenant_users (id, tenant_id, user_id, role, created_at, updated_at) VALUES ($1,$2,$3,'owner',$4,$4) ON CONFLICT DO NOTHING`,
    [`tu_${id}`, id, `usr_${id}`, T]);
}

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  process.env.JWT_SECRET ||= 'tenancy-test-secret-'.padEnd(48, 'z');
  ({ hashPassword } = await import('../src/auth/password.js'));
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await seedTenant(A, 'A');
  await seedTenant(B, 'B');
  const { createApp } = await import('../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  server?.close();
  for (const t of TENANT_TABLES) await admin.query(`DELETE FROM ${t} WHERE tenant_id IN ($1,$2)`, [A, B]).catch(() => {});
  await admin.query(`DELETE FROM users WHERE id IN ($1,$2)`, [`usr_${A}`, `usr_${B}`]);
  await admin.query(`DELETE FROM tenants WHERE id IN ($1,$2)`, [A, B]);
  await admin.end();
  const { pool } = await import('../src/db.js');
  await pool.end();
});

const call = (path, { token, method = 'GET', body } = {}) => fetch(`${base}${path}`, {
  method,
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
async function login(username, extra = {}) {
  const r = await call('/api/auth/login', { method: 'POST', body: { username, password: PW, ...extra } });
  return { status: r.status, body: await r.json() };
}

test('login puts the member tenant on the token', { skip }, async () => {
  const { status, body } = await login(`owner_${A}`);
  assert.equal(status, 200);
  assert.equal(body.user.tenant_id, A);
  assert.equal(body.user.role, 'owner');
});

test('a user cannot log into a tenant they do not belong to', { skip }, async () => {
  const { status } = await login(`owner_${A}`, { tenant_id: B });
  assert.equal(status, 403);
});

test('settings: each tenant sees only its own row, and a PATCH does not leak', { skip }, async () => {
  const a = (await login(`owner_${A}`)).body.token;
  const b = (await login(`owner_${B}`)).body.token;
  const sa = await (await call('/api/settings', { token: a })).json();
  const sb = await (await call('/api/settings', { token: b })).json();
  assert.equal(sa.id, `set_${A}`);
  assert.equal(sb.id, `set_${B}`);
  const before = (await admin.query(`SELECT updated_at FROM ai_settings WHERE tenant_id=$1`, [B])).rows[0].updated_at;
  await call('/api/settings', { token: a, method: 'PATCH', body: { temperature: 0.42 } });
  const afterB = (await admin.query(`SELECT updated_at FROM ai_settings WHERE tenant_id=$1`, [B])).rows[0].updated_at;
  assert.equal(String(afterB), String(before));
});

test('intents: same name in two tenants, each sees one', { skip }, async () => {
  const a = (await login(`owner_${A}`)).body.token;
  const r = await call('/api/intents?limit=1000', { token: a });
  const body = await r.json();
  const rows = body.rows || body.intents || body.data || body;
  const mine = (Array.isArray(rows) ? rows : []).filter((i) => i.name === 'shared_name');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].id, `int_${A}`);
});

test('as alayon_app: every tenant table hides the other tenant\'s rows', { skip }, async () => {
  const app = new pg.Client({ connectionString: APP });
  await app.connect();
  try {
    await app.query('BEGIN');
    await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [A]);
    for (const t of TENANT_TABLES) {
      const { rows } = await app.query(`SELECT count(*)::int AS n FROM ${t} WHERE tenant_id = $1`, [B]);
      assert.equal(rows[0].n, 0, `${t} leaked tenant B rows to tenant A`);
    }
    await app.query('ROLLBACK');
  } finally { await app.end(); }
});

test('as alayon_app: writing a row for another tenant is refused', { skip }, async () => {
  const app = new pg.Client({ connectionString: APP });
  await app.connect();
  try {
    await app.query('BEGIN');
    await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [A]);
    await assert.rejects(
      app.query(`INSERT INTO customers (id, tenant_id, created_at, updated_at) VALUES ('cus_x', $1, 0, 0)`, [B]),
      /row-level security/,
    );
    await app.query('ROLLBACK');
    await app.query('BEGIN');
    await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [A]);
    const { rowCount } = await app.query(`UPDATE customers SET first_name = 'pwned' WHERE id = $1`, [`cus_${B}`]);
    assert.equal(rowCount, 0);
    await app.query('ROLLBACK');
  } finally { await app.end(); }
});

test('as alayon_app: with no tenant set, nothing is visible', { skip }, async () => {
  const app = new pg.Client({ connectionString: APP });
  await app.connect();
  try {
    const { rows } = await app.query(`SELECT count(*)::int AS n FROM customers`);
    assert.equal(rows[0].n, 0);
  } finally { await app.end(); }
});

test('the customer summary view respects RLS', { skip }, async () => {
  const app = new pg.Client({ connectionString: APP });
  await app.connect();
  try {
    await app.query('BEGIN');
    await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [A]);
    const { rows } = await app.query(`SELECT * FROM ai_customers_summary`);
    assert.ok(rows.every((r) => !String(JSON.stringify(r)).includes(`cus_${B}`)));
    await app.query('ROLLBACK');
  } finally { await app.end(); }
});
