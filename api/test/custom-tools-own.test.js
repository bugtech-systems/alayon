// Owner-written custom tools (tools/custom.js): definitions are checked before they are saved,
// API tools fill {{placeholders}} and stay off private hosts, SQL tools bind every value and
// read only this store's rows of the Alayon POS tables. The SQL part needs TEST_ADMIN_DATABASE_URL
// (it stands in for the POS database) and TEST_DATABASE_URL.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';

// custom.js imports the database module, which reads DATABASE_URL once: point it at the test
// database before loading it.
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const { assertHostAllowed, compileSql, runOwnTool, validateDefinition, scopedSql, setPosSqlPool } = await import('../src/tools/custom.js');
const { setTenantStore } = await import('../src/pos/client.js');

test('a SQL definition must be one read-only SELECT with declared placeholders', () => {
  const ok = validateDefinition('sql', { query: 'SELECT name FROM products WHERE name ILIKE {{q}};', args: { q: 'string' } });
  assert.equal(ok.query, 'SELECT name FROM products WHERE name ILIKE {{q}}');
  assert.deepEqual(ok.required, ['q']);
  const rejects = (query, args = {}) => assert.throws(() => validateDefinition('sql', { query, args }));
  rejects('DELETE FROM products');
  rejects('SELECT 1; DROP TABLE products');
  rejects('WITH x AS (UPDATE products SET name = 1 RETURNING 1) SELECT * FROM x');
  rejects("SELECT set_config('app.tenant_id', 'other', true)");
  rejects('SELECT * FROM products WHERE id = $1');
  rejects('SELECT * FROM products WHERE id = {{pid}}');
  rejects('SELECT 1 -- note');
  // POS tables only, never schema-qualified (that would read past the store) or the catalogs.
  rejects('SELECT * FROM public."Customer"');
  rejects('SELECT * FROM "public"."Customer"');
  rejects('SELECT * FROM pg_user');
  rejects('SELECT table_name FROM information_schema.tables');
  // Words inside a string literal do not count as commands.
  assert.ok(validateDefinition('sql', { query: "SELECT 'update me' AS note" }));
  assert.ok(validateDefinition('sql', { query: 'SELECT c."name" FROM "Customer" c WHERE c."phone" = {{customer_phone}}' }));
});

test('a SQL tool runs inside the store scope: every POS table is redefined as the store\'s rows', () => {
  const { text, order } = scopedSql('SELECT "name" FROM "Customer" WHERE "phone" = {{customer_phone}}', ['Customer', 'Sale', 'SaleLine', 'RefreshToken', 'NewTable']);
  assert.deepEqual(order, ['customer_phone']);
  assert.match(text, /"Customer" AS \(SELECT t\.\* FROM public\."Customer" t WHERE t\."storeId" = \$2::text\)/);
  assert.match(text, /"SaleLine" AS \(SELECT t\.\* FROM public\."SaleLine" t WHERE t\."saleId" IN \(SELECT p\."id" FROM \(SELECT t\.\* FROM public\."Sale" t WHERE t\."merchantId" = \$2::text\) p\)\)/);
  // Secrets, and tables this version does not know, read as empty.
  assert.match(text, /"RefreshToken" AS \(SELECT NULL::text AS hidden WHERE false\)/);
  assert.match(text, /"NewTable" AS \(SELECT NULL::text AS hidden WHERE false\)/);
  assert.match(text, /SELECT \* FROM \(SELECT "name" FROM "Customer" WHERE "phone" = \$1\) AS tool_result LIMIT 51$/);
});

test('placeholders become numbered parameters, repeated names reuse theirs', () => {
  assert.deepEqual(compileSql('SELECT * FROM t WHERE a = {{x}} OR b = {{y}} OR c = {{x}} OR d = {{customer_phone}}'),
    { text: 'SELECT * FROM t WHERE a = $1 OR b = $2 OR c = $1 OR d = $3', order: ['x', 'y', 'customer_phone'] });
});

test('an API definition keeps placeholders out of the host and secrets out of the URL', () => {
  const def = validateDefinition('api', { url: 'https://example.com/loyalty/{{customer_phone}}?card={{card}}', args: { card: 'string' } });
  assert.equal(def.method, 'GET');
  assert.equal(def.mutating, false);
  assert.equal(validateDefinition('api', { url: 'https://example.com/x', method: 'post' }).mutating, true);
  assert.throws(() => validateDefinition('api', { url: 'https://{{host}}.example.com/', args: { host: 'string' } }));
  assert.throws(() => validateDefinition('api', { url: 'https://user:pw@example.com/' }));
  assert.throws(() => validateDefinition('api', { url: 'ftp://example.com/' }));
  assert.throws(() => validateDefinition('api', { url: 'https://example.com/', headers: { Host: 'x' } }));
});

test('private addresses need the admin allow list', async () => {
  delete process.env.CUSTOM_TOOL_ALLOW_HOSTS;
  for (const u of ['http://127.0.0.1/', 'http://10.1.2.3/', 'http://192.168.1.140:11434/', 'http://[::1]/', 'http://169.254.169.254/']) {
    await assert.rejects(assertHostAllowed(new URL(u)), /private address/, u);
  }
  await assertHostAllowed(new URL('http://93.184.216.34/'));
  process.env.CUSTOM_TOOL_ALLOW_HOSTS = '127.0.0.1';
  await assertHostAllowed(new URL('http://127.0.0.1:8080/'));
  delete process.env.CUSTOM_TOOL_ALLOW_HOSTS;
});

test('an API tool fills the URL, sends the rest as query and reads the result path', async () => {
  let seen;
  const server = http.createServer((req, res) => {
    seen = { url: req.url, auth: req.headers.authorization };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: { points: 120 } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.CUSTOM_TOOL_ALLOW_HOSTS = '127.0.0.1';
  try {
    const def = validateDefinition('api', {
      url: `http://127.0.0.1:${server.address().port}/points/{{customer_phone}}`,
      args: { branch: 'string' }, required: [], result_path: 'data.points',
    });
    const r = await runOwnTool('api', def, { args: { branch: 'main st' }, secret: 'Bearer t0k', ctx: { contactNumber: '9175550548' } });
    assert.equal(r.ok, true);
    assert.equal(r.data, 120);
    assert.equal(seen.url, '/points/9175550548?branch=main+st');
    assert.equal(seen.auth, 'Bearer t0k');
    const missing = await runOwnTool('api', validateDefinition('api', { url: 'http://127.0.0.1/x', args: { card: 'string' } }), {});
    assert.equal(missing.ok, false);
    assert.match(missing.message, /Missing card/);
  } finally {
    delete process.env.CUSTOM_TOOL_ALLOW_HOSTS;
    server.close();
  }
});

/* ── SQL tools against Postgres (the admin database stands in for the POS one) ── */
const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_tools_test';
let admin; let withTenant; let pool; let posPool;

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`INSERT INTO tenants (id, name, settings, created_at, updated_at) VALUES ($1,$1,'{}',0,0) ON CONFLICT DO NOTHING`, [T]);
  await admin.query(`CREATE TABLE IF NOT EXISTS "Customer" ("id" text PRIMARY KEY, "storeId" text, "name" text, "phone" text)`);
  await admin.query(`CREATE TABLE IF NOT EXISTS "RefreshToken" ("id" text PRIMARY KEY, "tokenHash" text)`);
  await admin.query(`INSERT INTO "Customer" VALUES ('c1', 'store_a', 'Ana', '0917 000 0001'), ('c2', 'store_b', 'Ben', '0917 000 0001') ON CONFLICT DO NOTHING`);
  await admin.query(`INSERT INTO "RefreshToken" VALUES ('r1', 'secret') ON CONFLICT DO NOTHING`);
  setTenantStore(T, 'store_a');
  posPool = new pg.Pool({ connectionString: ADMIN, max: 2 });
  setPosSqlPool(posPool);
  ({ withTenant, pool } = await import('../src/db.js'));
});

after(async () => {
  if (skip) return;
  setPosSqlPool(null);
  await posPool.end();
  await admin.query('DROP TABLE IF EXISTS "Customer", "RefreshToken"');
  await admin.end();
  await pool.end();
});

test('a SQL tool reads only the open store\'s POS rows and cannot write', { skip }, async () => {
  const run = (query, opts = {}) => withTenant(T, () => runOwnTool('sql', validateDefinition('sql', { query, args: opts.schema || {} }), opts));
  // The customer's phone is matched as the POS keeps it ("0917 000 0001").
  const mine = await run('SELECT "name" FROM "Customer" WHERE "phone" = {{customer_phone}}', { ctx: { contactNumber: '9170000001' } });
  assert.equal(mine.ok, true, mine.error);
  assert.deepEqual(mine.data.map((x) => x.name), ['Ana']);
  const all = await run('SELECT count(*)::int AS n FROM "Customer"');
  assert.equal(all.data[0].n, 1, 'the other store\'s customer is not visible');
  const secret = await run('SELECT * FROM "RefreshToken"');
  assert.equal(secret.ok, true);
  assert.equal(secret.data.length, 0, 'secrets read as empty');
  const aiTable = await run('SELECT * FROM ai_custom_tools');
  assert.equal(aiTable.data.length, 0, 'tables outside the POS list read as empty');
  // A bound value is data, never SQL.
  const inj = await run('SELECT "id" FROM "Customer" WHERE "id" = {{cid}}', { schema: { cid: 'string' }, args: { cid: "x' OR '1'='1" } });
  assert.equal(inj.ok, true);
  assert.equal(inj.data.length, 0);
});
