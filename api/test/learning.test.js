// Learning loop: a missed turn becomes a proposal, proposals cluster, a person
// approves one, the eval gate decides, and the change can be rolled back.
// Guided mode holds SMS replies; corrections become training rows.
// Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_learn_a';
const TABLES = ['ai_intent_proposals', 'ai_intent_versions', 'ai_intents', 'ai_reply_drafts', 'ai_training', 'sms_messages',
  'ai_procedures', 'ai_procedure_steps', 'ai_message_feedback', 'ai_messages', 'ai_sessions', 'ai_settings', 'session_events'];

let admin; let db; let learning; let server; let base; let signJwt; let turn;
const trained = [];
const fakeTrainer = async (row) => { trained.push(row); return `trn_fake_${trained.length}`; };

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  process.env.JWT_SECRET ||= 'learning-test-secret-'.padEnd(48, 'w');
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:9'; // no model: the real engine falls to low confidence
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1,$1,0,0) ON CONFLICT DO NOTHING`, [T]);
  await admin.query(`INSERT INTO ai_settings (id, tenant_id, created_at, updated_at) VALUES ($1,$2,0,0) ON CONFLICT DO NOTHING`, [`set_${T}`, T]);
  db = await import('../src/db.js');
  learning = {
    ...(await import('../src/learning/proposals.js')),
    ...(await import('../src/learning/activate.js')),
    ...(await import('../src/learning/cluster.js')),
    ...(await import('../src/learning/drafts.js')),
  };
  turn = await import('../src/langchain/turn.js');
  ({ signJwt } = await import('../src/auth/tokens.js'));
  const { createApp } = await import('../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  server?.close();
  for (const t of TABLES) await admin.query(`DELETE FROM ${t} WHERE tenant_id = $1`, [T]).catch(() => {});
  await admin.query(`DELETE FROM tenants WHERE id = $1`, [T]);
  await admin.end();
  await db.pool.end();
  const { closeRedis } = await import('../src/runtime/redis.js');
  await closeRedis();
  setTimeout(() => process.exit(0), 100).unref();
});

const inT = (fn) => db.withTenant(T, fn);
const api = (path, { role = 'owner', method = 'GET', body } = {}) => fetch(`${base}/api${path}`, {
  method,
  headers: { 'content-type': 'application/json', authorization: `Bearer ${signJwt({ sub: `u_${role}`, role, tenant_id: T, username: role })}` },
  body: body ? JSON.stringify(body) : undefined,
});

test('a turn the agent cannot place becomes a proposal (real engine, no model)', { skip }, async () => {
  turn.setTurnEngine(null);
  const r = await inT(() => turn.runTurn({ channel: 'studio', contactNumber: '09170000001', text: 'pwede po ba magpa-deliver sa Sabado ng gabi?' }));
  assert.equal(r.train_mode, 'off');
  await new Promise((res) => setTimeout(res, 300)); // proposal write is fire-and-forget
  const { rows } = await admin.query(`SELECT source, utterance, status FROM ai_intent_proposals WHERE tenant_id = $1`, [T]);
  assert.ok(rows.some((p) => p.utterance.includes('Sabado') && p.source === 'low_confidence' && p.status === 'pending'),
    `no proposal written; agent replied intent=${r.intent} confidence=${r.confidence}`);
});

test('similar proposals from different customers cluster and become ready', { skip }, async () => {
  await inT(async () => {
    for (const [i, text] of ['deliver sa Sabado ng gabi pwede?', 'pwede ba deliver Sabado gabi', 'Sabado gabi deliver po pwede'].entries()) {
      await learning.recordProposal({ utterance: text, contactNumber: `0917999000${i}` });
    }
    await learning.recordProposal({ utterance: 'ilang containers na hawak ko', contactNumber: '09170001111' });
    const embed = async (texts) => texts.map((t) => (/sabado/i.test(t) ? [1, 0.05, 0] : [0, 1, 0]));
    const out = await learning.clusterProposals({ embed, minSize: 3, minSessions: 2 });
    assert.equal(out.method, 'embedding');
    assert.ok(out.ready >= 1);
  });
  const { rows } = await admin.query(`SELECT status, cluster_size FROM ai_intent_proposals WHERE tenant_id = $1 AND utterance ILIKE '%sabado%'`, [T]);
  assert.ok(rows.every((r) => r.status === 'ready' && r.cluster_size >= 3));
});

test('only an owner or manager can approve; trainers are refused', { skip }, async () => {
  const p = (await admin.query(`SELECT id FROM ai_intent_proposals WHERE tenant_id = $1 AND status = 'ready' LIMIT 1`, [T])).rows[0];
  const r = await api(`/learning/proposals/${p.id}/approve?wait=1`, { role: 'trainer', method: 'POST', body: { name: 'weekend_delivery' } });
  assert.equal(r.status, 403);
});

test('approve → eval gate passes → intent is live; rollback retires it', { skip }, async () => {
  learning.setEvaluator(async ({ cases }) => cases.map((c) => ({ ...c, got: c.expected, ok: true })));
  const p = (await admin.query(`SELECT id FROM ai_intent_proposals WHERE tenant_id = $1 AND status = 'ready' LIMIT 1`, [T])).rows[0];
  const out = await inT(() => learning.approveProposal(p.id, { name: 'weekend_delivery', description: 'Asks for a weekend or evening delivery', scope: 'orders' },
    { reviewer: 'tester', wait: true, trainer: fakeTrainer }));
  assert.equal(out.state, 'approved', JSON.stringify(out));
  const live = (await admin.query(`SELECT is_active, status, version FROM ai_intents WHERE tenant_id = $1 AND name = 'weekend_delivery'`, [T])).rows[0];
  assert.deepEqual(live, { is_active: true, status: 'active', version: 1 });
  const { rows: props } = await admin.query(`SELECT status FROM ai_intent_proposals WHERE tenant_id = $1 AND intent_name = 'weekend_delivery'`, [T]);
  assert.ok(props.length >= 3 && props.every((x) => x.status === 'approved'), 'whole cluster approved');
  assert.ok(trained.filter((t) => t.intent === 'weekend_delivery').length >= 3, 'examples became training rows');

  const rb = await api('/learning/intents/weekend_delivery/rollback', { method: 'POST' });
  assert.equal(rb.status, 200);
  const after = (await admin.query(`SELECT is_active, status FROM ai_intents WHERE tenant_id = $1 AND name = 'weekend_delivery'`, [T])).rows[0];
  assert.deepEqual(after, { is_active: false, status: 'retired' });
});

test('a failing eval gate rolls the change back automatically', { skip }, async () => {
  learning.setEvaluator(async ({ cases }) => cases.map((c) => ({ ...c, got: 'something_else', ok: false })));
  const id = await inT(() => learning.recordProposal({ utterance: 'pa-check ng galoan ko', contactNumber: '09171112222' }));
  await inT(() => learning.recordProposal({ utterance: 'galoan balance ko po', contactNumber: '09171113333' }));
  const out = await inT(() => learning.approveProposal(id, { name: 'galoan_check', examples: ['pa-check ng galoan ko', 'galoan balance ko po'] },
    { reviewer: 'tester', wait: true, trainer: fakeTrainer }));
  assert.equal(out.state, 'eval_failed');
  const row = (await admin.query(`SELECT is_active, status FROM ai_intents WHERE tenant_id = $1 AND name = 'galoan_check'`, [T])).rows[0];
  assert.deepEqual(row, { is_active: false, status: 'retired' });
  const prop = (await admin.query(`SELECT status, eval FROM ai_intent_proposals WHERE id = $1`, [id])).rows[0];
  assert.equal(prop.status, 'eval_failed');
  assert.equal(prop.eval.passed, false);
});

test('approving into an existing intent makes version 2, and rollback restores version 1', { skip }, async () => {
  learning.setEvaluator(async ({ cases }) => cases.map((c) => ({ ...c, ok: true })));
  await admin.query(`INSERT INTO ai_intents (id, tenant_id, name, scope, description, is_active, status, version, created_at, updated_at)
                     VALUES ('int_orders_v1', $1, 'order_start', 'orders', 'original description', TRUE, 'active', 1, 0, 0)`, [T]);
  const id = await inT(() => learning.recordProposal({ utterance: 'order po 3 slim', contactNumber: '0917' }));
  const out = await inT(() => learning.approveProposal(id, { name: 'order_start', description: 'new description', examples: ['order po 3 slim', 'pa order ng 2 round'] },
    { reviewer: 'tester', wait: true, trainer: fakeTrainer }));
  assert.equal(out.state, 'approved');
  assert.equal((await admin.query(`SELECT version, description FROM ai_intents WHERE id = 'int_orders_v1'`)).rows[0].version, 2);
  await inT(() => learning.rollbackIntent('order_start', { reviewer: 'tester' }));
  const back = (await admin.query(`SELECT version, description, is_active FROM ai_intents WHERE id = 'int_orders_v1'`)).rows[0];
  assert.deepEqual(back, { version: 1, description: 'original description', is_active: true });
});

test('Guided mode holds SMS replies; studio chat is not held', { skip }, async () => {
  turn.setTurnEngine(async (a) => ({ ok: true, reply: `Opo, ${a.userText}`, intent: 'order_start', next_intent: 'order_details', scope: 'orders', confidence: 0.81, session: { id: 'ses_g1' }, slots: { quantity: 2 } }));
  const r = await api('/learning/train-mode', { method: 'PUT', body: { train_mode: 'guided' } });
  assert.equal(r.status, 200);
  const sms = await inT(() => turn.runTurn({ channel: 'sms', contactNumber: '09175550000', text: 'order 2 gallons' }));
  assert.equal(sms.held_for_review, true);
  assert.equal(sms.reply, null);
  const studio = await inT(() => turn.runTurn({ channel: 'studio', contactNumber: '09175550001', text: 'order 2 gallons' }));
  assert.ok(studio.reply);
  turn.setTurnEngine(null);
  await api('/learning/train-mode', { method: 'PUT', body: { train_mode: 'off' } });
});

test('sending a corrected draft queues the SMS and writes a labeled training row', { skip }, async () => {
  const d = (await admin.query(`SELECT id FROM ai_reply_drafts WHERE tenant_id = $1 AND status = 'pending' LIMIT 1`, [T])).rows[0];
  const before = trained.length;
  const out = await inT(() => learning.sendDraft(d.id, { reply: 'Sige po, 2 gallons. Saan po ide-deliver?', intent: 'order_start', reviewer: 'tester', trainer: fakeTrainer }));
  assert.equal(out.ok, true);
  assert.equal(out.corrected, true);
  const sms = (await admin.query(`SELECT direction, status, message FROM sms_messages WHERE id = $1`, [out.sms_message_id])).rows[0];
  assert.deepEqual(sms, { direction: 'outgoing', status: 'pending', message: 'Sige po, 2 gallons. Saan po ide-deliver?' });
  assert.equal(trained.length, before + 1);
  assert.equal(trained.at(-1).source, 'guided_review');
  const again = await inT(() => learning.sendDraft(d.id, { reviewer: 'tester', trainer: fakeTrainer }));
  assert.equal(again.status, 409, 'a draft is only sent once');
});

test('Free-mode learning tool writes a draft proposal only', { skip }, async () => {
  const { runTool } = await import('../src/tools/index.js');
  const res = await inT(() => runTool('learn.intent_propose',
    { args: { name: 'Bulk Discount', description: 'asks for a discount on 10+ gallons', reason: 'no intent fits' }, session: { id: 'ses_f1', last_user_text: 'may discount ba pag 10 gallons?' } }));
  assert.equal(res.ok, true);
  const p = (await admin.query(`SELECT source, status, suggested_name, utterance FROM ai_intent_proposals WHERE id = $1`, [res.data.proposal_id])).rows[0];
  assert.deepEqual(p, { source: 'free_mode', status: 'pending', suggested_name: 'bulk_discount', utterance: 'may discount ba pag 10 gallons?' });
});

test('procedure: create draft, edit, activate; only one active per intent', { skip }, async () => {
  const body = { intent_name: 'weekend_delivery', steps: [
    { description: 'Check the address', tool_name: 'customer.profile', prerequisites: ['customer.id'] },
    { description: 'Book the slot', tool_name: 'order.create', prerequisites: ['slots.date', 'slots.quantity'], next_intent: 'order_confirm' },
  ] };
  const c1 = await (await api('/learning/procedures', { role: 'trainer', method: 'POST', body })).json();
  const c2 = await (await api('/learning/procedures', { role: 'trainer', method: 'POST', body })).json();
  assert.ok(c1.id && c2.id);
  const edit = await api(`/learning/procedures/${c1.id}`, { role: 'trainer', method: 'PUT', body: { ...body, steps: body.steps.slice(0, 1) } });
  assert.equal(edit.status, 200);
  assert.equal((await api(`/learning/procedures/${c1.id}/activate`, { role: 'trainer', method: 'POST' })).status, 403);
  assert.equal((await api(`/learning/procedures/${c1.id}/activate`, { method: 'POST' })).status, 200);
  assert.equal((await api(`/learning/procedures/${c2.id}/activate`, { method: 'POST' })).status, 200);
  const { rows } = await admin.query(`SELECT id, status FROM ai_procedures WHERE tenant_id = $1 AND intent_name = 'weekend_delivery' ORDER BY version`, [T]);
  assert.deepEqual(rows.map((r) => r.status), ['retired', 'active']);
  const detail = await (await api(`/learning/procedures/${c1.id}`)).json();
  assert.equal(detail.steps.length, 1);
});

test('summary counts what is waiting', { skip }, async () => {
  const s = await (await api('/learning/summary', { role: 'cashier' })).json();
  assert.equal(s.ok, true);
  assert.equal(s.train_mode, 'off');
  assert.ok('pending' in s.proposals && 'pending' in s.drafts);
});
