// Owner-written custom tools (tools/custom.js): definitions are checked before they are saved,
// API tools fill {{placeholders}} and stay off private hosts, SQL tools bind every value and
// read only this store's rows. The SQL part needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';

// custom.js imports the database module, which reads DATABASE_URL once: point it at the test
// database before loading it.
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const { assertHostAllowed, compileSql, runOwnTool, validateDefinition } = await import('../src/tools/custom.js');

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
  // Words inside a string literal do not count as commands.
  assert.ok(validateDefinition('sql', { query: "SELECT 'update me' AS note" }));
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

/* ── SQL tools against Postgres ── */
const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_tools_test';
const OTHER = 'tnt_tools_other';
let admin; let withTenant; let pool;

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  for (const t of [T, OTHER]) {
    await admin.query(`INSERT INTO tenants (id, name, settings, created_at, updated_at) VALUES ($1,$1,'{}',0,0) ON CONFLICT DO NOTHING`, [t]);
  }
  await admin.query(`INSERT INTO ai_sessions (id, tenant_id, contact_number, created_at, updated_at)
    VALUES ('ses_tool_a', $1, '9170000001', 0, 0), ('ses_tool_b', $2, '9170000001', 0, 0) ON CONFLICT DO NOTHING`, [T, OTHER]);
  ({ withTenant, pool } = await import('../src/db.js'));
});

after(async () => {
  if (skip) return;
  await admin.query('DELETE FROM ai_sessions WHERE tenant_id = ANY($1)', [[T, OTHER]]);
  await admin.end();
  await pool.end();
});

test('a SQL tool reads only the open store and cannot write or reach other tables', { skip }, async () => {
  const def = validateDefinition('sql', { query: 'SELECT id FROM ai_sessions WHERE contact_number = {{customer_phone}}' });
  const r = await withTenant(T, () => runOwnTool('sql', def, { ctx: { contactNumber: '9170000001' } }));
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.data.map((x) => x.id), ['ses_tool_a']);
  // Tables outside the tool role's list (users, settings, the tools and their secrets) fail.
  const users = await withTenant(T, () => runOwnTool('sql', validateDefinition('sql', { query: 'SELECT * FROM ai_custom_tools' }), {}));
  assert.equal(users.ok, false);
  assert.match(users.error, /permission denied/);
  // A bound value is data, never SQL.
  const inj = await withTenant(T, () => runOwnTool('sql', validateDefinition('sql', { query: 'SELECT id FROM ai_sessions WHERE id = {{sid}}', args: { sid: 'string' } }), { args: { sid: "x' OR '1'='1" } }));
  assert.equal(inj.ok, true);
  assert.equal(inj.data.length, 0);
});
