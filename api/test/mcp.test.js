// MCP tool server: role-filtered listing, preview → commit with confirm token
// and idempotency key, replay, confirm_text for destructive tools, tenant binding.
// Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL (see tenancy.test.js).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;

const A = 'tnt_mcp_a';
const B = 'tnt_mcp_b';
let server; let base; let signJwt; let Client; let Transport; let admin;
const runs = { write: [], void: [] };

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  process.env.JWT_SECRET ||= 'mcp-test-secret-'.padEnd(48, 'q');
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  for (const t of [A, B]) {
    await admin.query(`INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1,$1,0,0) ON CONFLICT DO NOTHING`, [t]);
  }
  const tools = await import('../src/tools/index.js');
  tools.register({ name: 'test.read', description: 'read test', args: { q: 'string' }, handler: async ({ args }) => ({ ok: true, data: { echo: args.q } }) });
  tools.register({ name: 'test.write', description: 'write test', mutating: true, args: { qty: 'number', item: 'string' },
    handler: async ({ args }) => { runs.write.push(args); return { ok: true, data: { saved: args } }; } });
  tools.register({ name: 'test.order.void', description: 'void test', mutating: true, args: { order_id: 'string' },
    handler: async ({ args }) => { runs.void.push(args); return { ok: true, data: { voided: args.order_id } }; } });
  ({ signJwt } = await import('../src/auth/tokens.js'));
  ({ Client, StreamableHTTPClientTransport: Transport } = await import('@modelcontextprotocol/client'));
  const { createApp } = await import('../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  server?.close();
  for (const tbl of ['ai_tool_audit', 'ai_tool_idempotency']) await admin.query(`DELETE FROM ${tbl} WHERE tenant_id IN ($1,$2)`, [A, B]);
  await admin.query(`DELETE FROM tenants WHERE id IN ($1,$2)`, [A, B]);
  await admin.end();
  const { pool } = await import('../src/db.js');
  await pool.end();
});

async function connect(role, tenant = A, sub = `u_${role}`) {
  const token = signJwt({ sub, role, tenant_id: tenant });
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new Transport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return c;
}
const call = async (c, name, args) => (await c.callTool({ name, arguments: args })).structuredContent;

test('no token → 401', { skip }, async () => {
  const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 401);
});

test('cashier sees read tools only; manager sees writes with annotations; no tenant_id anywhere', { skip }, async () => {
  const cashier = await connect('cashier');
  const names = (await cashier.listTools()).tools.map((t) => t.name);
  assert.ok(names.includes('test.read'));
  assert.ok(!names.includes('test.write'));
  await cashier.close();

  const mgr = await connect('manager');
  const tools = (await mgr.listTools()).tools;
  const w = tools.find((t) => t.name === 'test.write');
  assert.equal(w.annotations.readOnlyHint, false);
  assert.equal(tools.find((t) => t.name === 'test.order.void').annotations.destructiveHint, true);
  assert.equal(tools.find((t) => t.name === 'test.read').annotations.readOnlyHint, true);
  for (const t of tools) assert.ok(!('tenant_id' in (t.inputSchema.properties || {})), `${t.name} exposes tenant_id`);
  await mgr.close();
});

test('read tools run at once and are audited', { skip }, async () => {
  const c = await connect('cashier');
  const out = await call(c, 'test.read', { q: 'hello' });
  assert.equal(out.phase, 'read');
  assert.equal(out.data.echo, 'hello');
  await c.close();
  const { rows } = await admin.query(`SELECT phase, actor_role FROM ai_tool_audit WHERE tenant_id = $1 AND tool = 'test.read'`, [A]);
  assert.ok(rows.some((r) => r.phase === 'read' && r.actor_role === 'cashier'));
});

test('write: preview, commit once, replay on retry, key reuse refused', { skip }, async () => {
  const c = await connect('manager');
  const before = runs.write.length;
  const pv = await call(c, 'test.write', { qty: 2, item: 'slim' });
  assert.equal(pv.phase, 'preview');
  assert.ok(pv.confirm_token);
  assert.equal(runs.write.length, before, 'preview does not run the tool');

  const noKey = await c.callTool({ name: 'test.write', arguments: { qty: 2, item: 'slim', confirm_token: pv.confirm_token } });
  assert.equal(noKey.isError, true);
  assert.equal(noKey.structuredContent.error.code, 'idempotency_key_required');

  const key = `k-${Date.now()}`;
  const commit = await call(c, 'test.write', { qty: 2, item: 'slim', confirm_token: pv.confirm_token, idempotency_key: key });
  assert.equal(commit.phase, 'commit');
  assert.equal(runs.write.length, before + 1);

  const again = await call(c, 'test.write', { qty: 2, item: 'slim', confirm_token: pv.confirm_token, idempotency_key: key });
  assert.equal(again.phase, 'replay');
  assert.equal(runs.write.length, before + 1, 'retry did not run the tool twice');

  const pv2 = await call(c, 'test.write', { qty: 5, item: 'slim' });
  const reuse = await c.callTool({ name: 'test.write', arguments: { qty: 5, item: 'slim', confirm_token: pv2.confirm_token, idempotency_key: key } });
  assert.equal(reuse.structuredContent.error.code, 'idempotency_key_reused');

  const tampered = await c.callTool({ name: 'test.write', arguments: { qty: 9, item: 'slim', confirm_token: pv.confirm_token, idempotency_key: `k2-${Date.now()}` } });
  assert.equal(tampered.structuredContent.error.code, 'confirm_token_invalid');
  await c.close();
});

test('destructive write needs the record code retyped', { skip }, async () => {
  const c = await connect('owner');
  const pv = await call(c, 'test.order.void', { order_id: 'ORD-1042' });
  assert.equal(pv.requires_confirm_text, 'ORD-1042');
  const wrong = await c.callTool({ name: 'test.order.void', arguments: { order_id: 'ORD-1042', confirm_token: pv.confirm_token, idempotency_key: `v-${Date.now()}`, confirm_text: 'yes' } });
  assert.equal(wrong.structuredContent.error.code, 'confirm_text_mismatch');
  const ok = await call(c, 'test.order.void', { order_id: 'ORD-1042', confirm_token: pv.confirm_token, idempotency_key: `v2-${Date.now()}`, confirm_text: 'ORD-1042' });
  assert.equal(ok.phase, 'commit');
  await c.close();
});

test('a confirm token from one tenant does not work in another, and audit rows stay per tenant', { skip }, async () => {
  const a = await connect('manager', A, 'same_user');
  const pv = await call(a, 'test.write', { qty: 1, item: 'x' });
  await a.close();
  const b = await connect('manager', B, 'same_user');
  const out = await b.callTool({ name: 'test.write', arguments: { qty: 1, item: 'x', confirm_token: pv.confirm_token, idempotency_key: `t-${Date.now()}` } });
  assert.equal(out.structuredContent.error.code, 'confirm_token_invalid');
  await b.close();

  const app = new pg.Client({ connectionString: APP });
  await app.connect();
  await app.query('BEGIN');
  await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [B]);
  const { rows } = await app.query(`SELECT count(*)::int AS n FROM ai_tool_audit WHERE tenant_id = $1`, [A]);
  assert.equal(rows[0].n, 0);
  await assert.rejects(app.query(`UPDATE ai_tool_audit SET ok = true`), /permission denied/);
  await app.query('ROLLBACK');
  await app.end();
});
