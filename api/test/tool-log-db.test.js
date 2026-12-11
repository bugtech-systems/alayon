// The Tool log against Postgres: a tool call from the agent lands in ai_tool_audit with its input
// (masked), the steps it ran, its message and its output data, linked to the session.
// Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL (api-test).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_tool_log';

let admin; let db; let tools; let toolLog;

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1,$1,0,0) ON CONFLICT DO NOTHING`, [T]);
  await admin.query(`DELETE FROM ai_tool_audit WHERE tenant_id = $1`, [T]);
  db = await import('../src/db.js');
  tools = await import('../src/tools/index.js');
  toolLog = await import('../src/tools/toolLog.js');
  tools.register({
    name: 'test_log_lookup', description: 'test', mutating: false, args: { contact_number: 'phone' }, source: 'default',
    async handler({ args }) {
      toolLog.traceStep('pos', { method: 'GET', path: '/customers?q=09******67', status: 200, ms: 3, rows: 1 });
      return { ok: true, message: 'Found 1 customer.', data: { name: 'Ana Cruz', phone: args.contact_number, balance_php: 30 } };
    },
  });
  tools.register({
    name: 'test_log_broken', description: 'test', mutating: false, args: {},
    async handler() { toolLog.traceStep('pos', { method: 'GET', path: '/catalog', status: null, error: 'POS API unreachable' }); return { ok: false, message: 'Could not read the catalog.', error: 'POS API unreachable' }; },
  });
});

after(async () => {
  if (skip) return;
  await admin.query(`DELETE FROM ai_tool_audit WHERE tenant_id = $1`, [T]);
  await admin.end();
  await db.pool?.end?.();
});

test('an agent tool call is logged with input, steps and output', { skip }, async () => {
  const res = await db.withTenant(T, () => tools.runTool('test_log_lookup', { args: { contact_number: '09171234567' }, session: { id: 'ses_tool_log' } }));
  assert.equal(res.ok, true);
  assert.equal(res.steps.length, 1, 'the caller sees the steps too');
  const { rows: [row] } = await admin.query(`SELECT * FROM ai_tool_audit WHERE tenant_id = $1 AND tool = 'test_log_lookup'`, [T]);
  assert.equal(row.channel, 'agent');
  assert.equal(row.phase, 'read');
  assert.equal(row.session_id, 'ses_tool_log');
  assert.equal(row.source, 'default');
  assert.equal(row.message, 'Found 1 customer.');
  assert.notEqual(row.args.contact_number, '09171234567', 'input masked');
  assert.equal(row.result.name, 'Ana Cruz');
  assert.notEqual(row.result.phone, '09171234567', 'output contact masked');
  assert.equal(row.steps[0].path, '/customers?q=09******67');
  assert.equal(typeof row.duration_ms, 'number');
});

test('a failed call keeps the error and the step that failed', { skip }, async () => {
  const res = await db.withTenant(T, () => tools.runTool('test_log_broken', { args: {}, session: null, channel: 'studio', actor: { id: 'u_owner', role: 'owner' } }));
  assert.equal(res.ok, false);
  const { rows: [row] } = await admin.query(`SELECT * FROM ai_tool_audit WHERE tenant_id = $1 AND tool = 'test_log_broken'`, [T]);
  assert.equal(row.phase, 'failed');
  assert.equal(row.channel, 'studio');
  assert.equal(row.actor, 'u_owner');
  assert.equal(row.error, 'POS API unreachable');
  assert.equal(row.steps[0].error, 'POS API unreachable');
});
