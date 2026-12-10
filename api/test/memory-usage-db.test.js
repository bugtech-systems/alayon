// Memory usage and "what the agent learned" against Postgres: a rated reply moves the
// weight of the examples it used, and /memory/usage reports the counts per record.
// Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL (api-test).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_usage_test';
const OTHER = 'tnt_usage_other';
const TABLES = ['ai_message_feedback', 'ai_intent_proposals', 'ai_messages', 'ai_sessions', 'ai_training', 'tenant_users'];

let admin; let db; let server; let base; let signJwt;

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  process.env.JWT_SECRET ||= 'usage-test-secret-'.padEnd(48, 'u');
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:9';
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  const now = Date.now();
  for (const t of [T, OTHER]) {
    await admin.query(`INSERT INTO tenants (id, name, settings, created_at, updated_at) VALUES ($1,$1,'{}',0,0) ON CONFLICT DO NOTHING`, [t]);
  }
  await admin.query(`INSERT INTO users (id, username, role, created_at, updated_at) VALUES ('u_usage','u_usage','owner',0,0) ON CONFLICT DO NOTHING`);
  await admin.query(`INSERT INTO tenant_users (id, tenant_id, user_id, role, created_at, updated_at) VALUES ('tu_usage',$1,'u_usage','owner',0,0) ON CONFLICT DO NOTHING`, [T]);
  await admin.query(
    `INSERT INTO ai_training (id, tenant_id, intent, kind, user_text, response_text, memory_type, content, created_at, updated_at)
     VALUES ('trn_usage_ex', $1, 'water_price', 'example', 'magkano refill', 'PHP 30 po ang refill', 'example',
             '{"intent":"water_price","customer":"magkano refill","reply":"PHP 30 po ang refill","stage":"respond"}', 0, 0),
            ('trn_usage_fact', $1, 'store_hours', 'knowledge', 'hours', 'Bukas 7am-7pm', 'knowledge',
             '{"subject":"Hours","fact":"Bukas 7am-7pm"}', 0, 0)`, [T]);
  await admin.query(`INSERT INTO ai_sessions (id, tenant_id, created_at, updated_at) VALUES ('ses_usage', $1, 0, 0), ('ses_usage_o', $2, 0, 0)`, [T, OTHER]);
  // The same example id in another store must not count here (RLS).
  await admin.query(
    `INSERT INTO ai_messages (id, tenant_id, session_id, direction, message, meta, created_at, updated_at)
     VALUES ('msg_usage_other', $1, 'ses_usage_o', 'out', 'x', '{"loop":{"memory":{"examples":["trn_usage_ex"]}}}', $2, $2)`, [OTHER, now]);
  await admin.query(
    `INSERT INTO ai_messages (id, tenant_id, session_id, direction, message, created_at, updated_at)
     VALUES ('msg_usage_in', $1, 'ses_usage', 'in', 'magkano po refill', $2, $2)`, [T, now]);
  await admin.query(
    `INSERT INTO ai_messages (id, tenant_id, session_id, parent_id, direction, message, meta, created_at, updated_at)
     VALUES ('msg_usage_out', $1, 'ses_usage', 'msg_usage_in', 'out', 'PHP 30 po', $2, $3, $3)`,
    [T, JSON.stringify({ loop: { memory: { procedure: null, facts: ['trn_usage_fact'], examples: ['trn_usage_ex'], phrasings: [] } } }), now + 1]);
  db = await import('../src/db.js');
  ({ signJwt } = await import('../src/auth/tokens.js'));
  const { createApp } = await import('../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  server?.close();
  for (const t of [T, OTHER]) {
    for (const table of TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [t]).catch(() => {});
    await admin.query(`DELETE FROM tenants WHERE id = $1`, [t]);
  }
  await admin.query(`DELETE FROM users WHERE id = 'u_usage'`);
  await admin.end();
  await db.pool.end();
  const { closeRedis } = await import('../src/runtime/redis.js');
  await closeRedis();
  setTimeout(() => process.exit(0), 100).unref();
});

const api = (p, { method = 'GET', body } = {}) => fetch(`${base}/api${p}`, {
  method,
  headers: { 'content-type': 'application/json', authorization: `Bearer ${signJwt({ sub: 'u_usage', role: 'owner', tenant_id: T, username: 'u_usage' })}` },
  body: body ? JSON.stringify(body) : undefined,
});

test('a good rating reports what the agent learned and moves the example weight', { skip }, async () => {
  const r = await api('/messages/msg_usage_out/feedback', { method: 'POST', body: { feedback: 'up' } });
  const out = await r.json();
  assert.equal(r.status, 201, JSON.stringify(out));
  const ex = out.learned.find((i) => i.id === 'trn_usage_ex');
  const fact = out.learned.find((i) => i.id === 'trn_usage_fact');
  assert.equal(ex.store, 'example');
  assert.match(ex.label, /magkano refill/);
  assert.equal(ex.weight_before, 1);
  assert.ok(ex.weight_after > 1, `weight ${ex.weight_after}`);
  assert.equal(ex.changed, true);
  assert.equal(fact.store, 'knowledge');
  // Facts learn from ratings too (retrieve.js memoryFeedbackWeights), as in the sandbox.
  assert.ok(fact.weight_after > 1, `fact weight ${fact.weight_after}`);
  assert.equal(fact.good, 1);
});

test('memory usage counts only this store\'s replies', { skip }, async () => {
  const out = await (await api('/memory/usage?ids=trn_usage_ex,trn_usage_fact,trn_missing')).json();
  assert.equal(out.usage.trn_usage_ex.used, 1);
  assert.equal(out.usage.trn_usage_ex.good, 1);
  assert.ok(out.usage.trn_usage_ex.weight > 1);
  assert.equal(out.usage.trn_usage_fact.used, 1);
  assert.equal(out.usage.trn_missing, undefined);
});

test('a bad rating turns the weight down', { skip }, async () => {
  const out = await (await api('/messages/msg_usage_out/feedback', { method: 'POST', body: { feedback: 'down' } })).json();
  const ex = out.learned.find((i) => i.id === 'trn_usage_ex');
  assert.ok(ex.weight_before > 1);
  assert.ok(ex.weight_after < 1, `weight ${ex.weight_after}`);
});
