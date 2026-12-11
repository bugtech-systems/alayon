// Studio intent flows against Postgres: a proposal drafted into a full intent form
// (stubbed model), approved with that form, edited into new versions and restored.
// Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL (api-test).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_intent_studio';
const TABLES = ['ai_training', 'ai_procedure_steps', 'ai_procedures', 'ai_intent_versions', 'ai_intent_proposals', 'ai_intents', 'ai_settings'];

let admin; let db; let server; let base; let signJwt; let studio; let activate;

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  process.env.JWT_SECRET ||= 'intent-studio-test-'.padEnd(48, 's');
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:9';
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1,$1,0,0) ON CONFLICT DO NOTHING`, [T]);
  await admin.query(`INSERT INTO ai_settings (id, tenant_id, created_at, updated_at) VALUES ($1,$2,0,0) ON CONFLICT DO NOTHING`, [`set_${T}`, T]);
  for (const [name, scope] of [['order_status', 'orders'], ['alayon_help', 'help']]) {
    await admin.query(`INSERT INTO ai_intents (id, tenant_id, name, scope, description, is_active, status, version, created_at, updated_at)
                       VALUES ($1,$2,$3,$4,$5,TRUE,'active',1,0,0)`, [`int_${T}_${name}`, T, name, scope, `${name} intent`]);
  }
  await admin.query(`INSERT INTO ai_intent_proposals (id, tenant_id, status, utterance, suggested_name, created_at, updated_at)
                     VALUES ('prop_${T}', $1, 'ready', 'pwede po magpa-schedule ng refill sa Sabado', 'refill_schedule', 0, 0)`, [T]);
  db = await import('../src/db.js');
  studio = await import('../src/routes/intentStudio.js');
  activate = await import('../src/learning/activate.js');
  activate.setEvaluator(async ({ cases }) => cases.map((c) => ({ ...c, got: c.expected, ok: true })));
  ({ signJwt } = await import('../src/auth/tokens.js'));
  const { createApp } = await import('../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  server?.close();
  for (const table of TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [T]).catch(() => {});
  await admin.query(`DELETE FROM tenants WHERE id = $1`, [T]);
  await admin.end();
  await db.pool.end();
  const { closeRedis } = await import('../src/runtime/redis.js');
  await closeRedis();
  setTimeout(() => process.exit(0), 100).unref();
});

const api = (p, { role = 'owner', method = 'GET', body } = {}) => fetch(`${base}/api${p}`, {
  method,
  headers: { 'content-type': 'application/json', authorization: `Bearer ${signJwt({ sub: `u_${role}`, role, tenant_id: T, username: role })}` },
  body: body ? JSON.stringify(body) : undefined,
});

const MODEL_DRAFT = {
  name: 'refill_schedule', title: 'Schedule a refill',
  description: 'Customer wants a refill delivered on a chosen day; the agent collects quantity and day, then places the order.',
  scope: 'orders', flow_mode: 'guided',
  examples: ['refill po sa Sabado', 'pa-deliver ng 3 galon bukas', 'schedule refill next week'],
  slot_schema: [
    { name: 'quantity', type: 'integer', label: 'Quantity', prompt: 'Ilang galon po?', required: true },
    { name: 'schedule', type: 'date', label: 'Day', prompt: 'Kailan po ang delivery?', required: true },
  ],
  tool_name: 'order_create', tool_payload_map: {},
  confirmation_template: 'Itutuloy ko po ba ang {{slots.quantity}} galon sa {{slots.schedule}}?',
  next_intents: ['order_status', 'not_real'],
  procedure_steps: [{ instruction: 'Ask for quantity and day', tool: null }, { instruction: 'Create the order after the customer confirms', tool: 'order_create' }],
};

let draft;

test('a proposal is drafted into a complete intent form and kept on the proposal', { skip }, async () => {
  studio.setDraftLlm(async () => ({ text: JSON.stringify(MODEL_DRAFT), model: 'stub' }));
  assert.equal((await api(`/learning/proposals/prop_${T}/draft`, { role: 'cashier', method: 'POST' })).status, 403);
  const r = await api(`/learning/proposals/prop_${T}/draft`, { role: 'trainer', method: 'POST' });
  assert.equal(r.status, 200);
  const out = await r.json();
  assert.equal(out.drafted_by, 'model');
  assert.equal(out.valid, true, JSON.stringify(out.checks));
  draft = out.draft;
  assert.equal(draft.confirmation_required, true);
  assert.deepEqual(draft.tool_payload_map, { quantity: 'quantity', schedule: 'schedule' });
  assert.deepEqual(draft.next_intents, ['order_status']);
  assert.ok(draft.examples.includes('pwede po magpa-schedule ng refill sa Sabado'));
  const saved = (await admin.query(`SELECT suggested FROM ai_intent_proposals WHERE id = $1`, [`prop_${T}`])).rows[0].suggested;
  assert.equal(saved.intent_draft.draft.name, 'refill_schedule');
});

test('the form check endpoint reports problems without saving', { skip }, async () => {
  const r = await (await api('/intents/check', { role: 'trainer', method: 'POST', body: { ...draft, tool_name: 'pos.magic', examples: ['ok'] } })).json();
  assert.equal(r.valid, false);
  assert.ok(r.checks.some((c) => c.path === 'tool_name' && c.level === 'fixed'));
  assert.ok(r.checks.some((c) => c.path === 'examples' && c.level === 'error'));
});

test('approving with the full form sets every field, and the procedure goes live with the intent', { skip }, async () => {
  assert.equal((await api(`/learning/proposals/prop_${T}/approve?wait=1`, { method: 'POST', body: { ...draft, examples: [] } })).status, 400);
  const r = await api(`/learning/proposals/prop_${T}/approve?wait=1`, { method: 'POST', body: draft });
  const out = await r.json();
  assert.equal(r.status, 200, JSON.stringify(out));
  assert.equal(out.state, 'approved');
  assert.ok(out.procedure_id);
  const row = (await admin.query(`SELECT * FROM ai_intents WHERE tenant_id = $1 AND name = 'refill_schedule'`, [T])).rows[0];
  assert.equal(row.metadata.title, 'Schedule a refill');
  assert.equal(row.flow_mode, 'guided');
  assert.equal(row.confirmation_required, true);
  assert.equal(row.requires_tool, true);
  // Stored in the one argument syntax (the form sent bare slot names).
  assert.deepEqual(row.tool_payload_map, { quantity: '{{slots.quantity}}', schedule: '{{slots.schedule}}' });
  assert.match(row.confirmation_template, /Itutuloy/);
  const proc = (await admin.query(`SELECT status FROM ai_procedures WHERE id = $1`, [out.procedure_id])).rows[0];
  assert.equal(proc.status, 'active');
});

test('each edit is a version, and owners restore any version', { skip }, async () => {
  const id = `int_${T}_order_status`;
  for (const description of ['Second wording of order status', 'Third wording of order status']) {
    assert.equal((await api(`/intents/${id}`, { role: 'trainer', method: 'PUT', body: { description } })).status, 200);
  }
  const now = (await admin.query(`SELECT description, version FROM ai_intents WHERE id = $1`, [id])).rows[0];
  assert.equal(now.version, 3);
  const versions = (await (await api('/learning/intents/order_status/versions')).json()).rows;
  assert.equal(versions.length, 2);
  const first = versions.find((v) => v.snapshot.version === 1);
  assert.equal(first.reason, 'edit');

  assert.equal((await api(`/learning/intents/order_status/versions/${first.id}/restore`, { role: 'trainer', method: 'POST' })).status, 403);
  const r = await (await api(`/learning/intents/order_status/versions/${first.id}/restore`, { method: 'POST' })).json();
  assert.equal(r.ok, true);
  assert.equal(r.restored_from, 1);
  const back = (await admin.query(`SELECT description, version FROM ai_intents WHERE id = $1`, [id])).rows[0];
  assert.equal(back.description, 'order_status intent');
  assert.equal(back.version, 4);
  const after = (await (await api('/learning/intents/order_status/versions')).json()).rows;
  assert.equal(after[0].reason, 'restore');
  assert.equal(after[0].snapshot.description, 'Third wording of order status');
});
