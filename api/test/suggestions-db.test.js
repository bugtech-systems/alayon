// Training suggestions against Postgres: trainer picks wait in Review, approving one writes
// memory and moves quality and weights, other stores never see them, and a turn that wrote
// to the POS cannot be re-run. Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL (api-test).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_sug_test';
const OTHER = 'tnt_sug_other';
const TABLES = ['ai_training_suggestions', 'ai_message_feedback', 'ai_intent_proposals', 'ai_messages', 'ai_sessions', 'ai_training', 'ai_intents', 'tenant_users'];

let admin; let db; let server; let base; let signJwt;

const meta = (extra = {}) => JSON.stringify({
  loop: { channel: 'playground', route: { intent: 'water_price' }, memory: { procedure: null, facts: ['trn_sug_fact'], examples: ['trn_sug_ex'], phrasings: ['trn_sug_ph'] }, ...extra },
  analysis: { session: { before: { current_intent: 'help_menu' } } },
});

async function turn(id, { text = 'pa order po ng 2 slim', reply = 'PHP 30 po ang refill', metaJson = meta(), at = Date.now() } = {}) {
  await admin.query(`INSERT INTO ai_messages (id, tenant_id, session_id, direction, message, created_at, updated_at) VALUES ($1, $2, 'ses_sug', 'in', $3, $4, $4)`,
    [`${id}_in`, T, text, at]);
  await admin.query(`INSERT INTO ai_messages (id, tenant_id, session_id, parent_id, direction, message, meta, created_at, updated_at)
                     VALUES ($1, $2, 'ses_sug', $3, 'out', $4, $5, $6, $6)`, [id, T, `${id}_in`, reply, metaJson, at + 1]);
}

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  process.env.JWT_SECRET ||= 'sug-test-secret-'.padEnd(48, 's');
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:9';
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  for (const t of [T, OTHER]) {
    await admin.query(`INSERT INTO tenants (id, name, settings, created_at, updated_at) VALUES ($1,$1,'{}',0,0) ON CONFLICT DO NOTHING`, [t]);
  }
  await admin.query(`INSERT INTO users (id, username, role, created_at, updated_at) VALUES ('u_sug','u_sug','owner',0,0), ('u_sug_o','u_sug_o','owner',0,0), ('u_sug_tr','u_sug_tr','trainer',0,0) ON CONFLICT DO NOTHING`);
  await admin.query(`INSERT INTO tenant_users (id, tenant_id, user_id, role, created_at, updated_at)
                     VALUES ('tu_sug',$1,'u_sug','owner',0,0), ('tu_sug_o',$2,'u_sug_o','owner',0,0), ('tu_sug_tr',$1,'u_sug_tr','trainer',0,0) ON CONFLICT DO NOTHING`, [T, OTHER]);
  await admin.query(`INSERT INTO ai_intents (id, tenant_id, name, scope, description, is_active, status, version, created_at, updated_at)
                     VALUES ('int_sug_order', $1, 'order_create', 'orders', 'Place an order', TRUE, 'active', 1, 0, 0)`, [T]);
  await admin.query(
    `INSERT INTO ai_training (id, tenant_id, intent, current_intent, kind, user_text, response_text, memory_type, quality, content, created_at, updated_at)
     VALUES ('trn_sug_ex', $1, 'water_price', 'water_price', 'example', 'magkano refill', 'PHP 30 po', 'example', 1, '{"intent":"water_price","customer":"magkano refill","reply":"PHP 30 po"}', 0, 0),
            ('trn_sug_fact', $1, 'water_price', 'water_price', 'knowledge', 'Refill PHP 30', NULL, 'knowledge', 1, '{"subject":"Price","fact":"Refill PHP 30"}', 0, 0),
            ('trn_sug_ph', $1, 'water_price', 'water_price', 'promoted', 'pa order po ng 2', NULL, 'phrasing', 1, '{"intent":"water_price","text":"pa order po ng 2"}', 0, 0)`, [T]);
  await admin.query(`INSERT INTO ai_sessions (id, tenant_id, created_at, updated_at) VALUES ('ses_sug', $1, 0, 0)`, [T]);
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
  await admin.query(`DELETE FROM users WHERE id IN ('u_sug','u_sug_o','u_sug_tr')`);
  await admin.end();
  await db.pool.end();
  const { closeRedis } = await import('../src/runtime/redis.js');
  await closeRedis();
  setTimeout(() => process.exit(0), 100).unref();
});

const TOKENS = {
  owner: { sub: 'u_sug', role: 'owner', tenant_id: T, username: 'u_sug' },
  other: { sub: 'u_sug_o', role: 'owner', tenant_id: OTHER, username: 'u_sug_o' },
  trainer: { sub: 'u_sug_tr', role: 'trainer', tenant_id: T, username: 'u_sug_tr' },
};
const api = (p, { method = 'GET', body, as = 'owner' } = {}) => fetch(`${base}/api${p}`, {
  method,
  headers: { 'content-type': 'application/json', authorization: `Bearer ${signJwt(TOKENS[as])}` },
  body: body ? JSON.stringify(body) : undefined,
});

test('an intent pick waits in Review and approving it adds a phrasing and lowers the misrouting one', { skip }, async () => {
  await turn('msg_sug_1');
  const r = await api('/messages/msg_sug_1/suggestions', { method: 'POST', as: 'trainer', body: { kind: 'intent_example', intent: 'order_create' } });
  const made = await r.json();
  assert.equal(r.status, 201, JSON.stringify(made));
  assert.equal(made.suggestion.status, 'pending');
  assert.equal(made.suggestion.from_intent, 'water_price');
  assert.equal(made.suggestion.utterance, 'pa order po ng 2 slim');

  // Nothing is learned before approval.
  const none = await admin.query(`SELECT count(*)::int AS n FROM ai_training WHERE tenant_id = $1 AND memory_type = 'phrasing' AND intent = 'order_create'`, [T]);
  assert.equal(none.rows[0].n, 0);

  // A trainer cannot approve; an owner can.
  assert.equal((await api(`/learning/suggestions/${made.suggestion.id}/approve`, { method: 'POST', as: 'trainer', body: {} })).status, 403);
  const a = await api(`/learning/suggestions/${made.suggestion.id}/approve`, { method: 'POST', body: {} });
  const out = await a.json();
  assert.equal(a.status, 200, JSON.stringify(out));
  assert.equal(out.suggestion.status, 'approved');
  assert.equal(out.learned.created[0].store, 'phrasing');
  const ph = await admin.query(`SELECT user_text, current_intent, prev_intent FROM ai_training WHERE id = $1`, [out.learned.created[0].id]);
  assert.deepEqual(ph.rows[0], { user_text: 'pa order po ng 2 slim', current_intent: 'order_create', prev_intent: 'help_menu' });
  assert.deepEqual(out.learned.quality.map((q) => [q.id, q.quality_before, q.quality_after]), [['trn_sug_ph', 1, 0.95]]);

  // A second approval is refused.
  assert.equal((await api(`/learning/suggestions/${made.suggestion.id}/approve`, { method: 'POST', body: {} })).status, 409);
});

test('picking an alternative queues a preferred reply; approving rates the original down', { skip }, async () => {
  const alts = [
    { id: 'msg_sug_2:original', style: 'original', label: 'Original', text: 'PHP 30 po ang refill' },
    { id: 'msg_sug_2:short', style: 'short', label: 'Short and direct', text: 'Refill: PHP 30 po.' },
  ];
  await turn('msg_sug_2', { text: 'magkano po refill', metaJson: JSON.stringify({ ...JSON.parse(meta()), alternatives: alts }) });
  const p = await api('/playground/turns/msg_sug_2/pick', { method: 'POST', as: 'trainer', body: { alternative_id: 'msg_sug_2:short' } });
  const picked = await p.json();
  assert.equal(p.status, 201, JSON.stringify(picked));
  assert.equal(picked.suggestion.kind, 'preferred_reply');
  assert.deepEqual(picked.suggestion.rejected_texts, ['PHP 30 po ang refill']);

  const a = await api(`/learning/suggestions/${picked.suggestion.id}/approve`, { method: 'POST', body: {} });
  const out = await a.json();
  assert.equal(a.status, 200, JSON.stringify(out));
  assert.equal(out.learned.rated_original, 'down');
  const ex = out.learned.weights.find((w) => w.id === 'trn_sug_ex');
  assert.ok(ex?.changed, JSON.stringify(out.learned.weights));
  assert.ok(ex.weight_after < ex.weight_before);
  const created = await admin.query(`SELECT response_text, memory_type FROM ai_training WHERE id = $1`, [out.learned.created[0].id]);
  assert.deepEqual(created.rows[0], { response_text: 'Refill: PHP 30 po.', memory_type: 'example' });
});

test('a correction in feedback becomes a suggestion instead of being only stored', { skip }, async () => {
  await turn('msg_sug_3', { text: 'kailan po delivery' });
  const r = await api('/messages/msg_sug_3/feedback', { method: 'POST', as: 'trainer', body: { feedback: 'correction', corrected_reply: 'Bukas po ng umaga ang delivery.' } });
  const out = await r.json();
  assert.equal(r.status, 201, JSON.stringify(out));
  assert.equal(out.suggestion_ids.length, 1);
  const list = await (await api('/learning/suggestions?kind=reply_correction')).json();
  assert.ok(list.rows.some((s) => s.message_id === 'msg_sug_3' && s.response_text === 'Bukas po ng umaga ang delivery.'));
});

test('another store never sees or approves these suggestions', { skip }, async () => {
  const mine = await (await api('/learning/suggestions?status=all')).json();
  assert.ok(mine.rows.length >= 3);
  const theirs = await (await api('/learning/suggestions?status=all', { as: 'other' })).json();
  assert.equal(theirs.rows.length, 0);
  const pending = mine.rows.find((s) => s.status === 'pending');
  assert.equal((await api(`/learning/suggestions/${pending.id}/approve`, { method: 'POST', as: 'other', body: {} })).status, 404);
});

test('re-run is refused for a turn that wrote to the POS, an old turn, or an unknown intent', { skip }, async () => {
  await turn('msg_sug_w', { metaJson: meta({ tools: [{ tool: 'order.create', write: true, ok: true }] }), at: Date.now() + 10_000 });
  const w = await api('/playground/turns/msg_sug_w/rerun', { method: 'POST', as: 'trainer', body: { intent: 'order_create' } });
  assert.equal(w.status, 409);
  assert.match((await w.json()).error, /POS data/);
  const old = await api('/playground/turns/msg_sug_1/rerun', { method: 'POST', as: 'trainer', body: { intent: 'order_create' } });
  assert.equal(old.status, 409);
  const bad = await api('/playground/turns/msg_sug_w/rerun', { method: 'POST', as: 'trainer', body: { intent: 'no_such_intent' } });
  assert.equal(bad.status, 400);
});

test('alternatives are refused for a confirmation question', { skip }, async () => {
  const m = JSON.parse(meta());
  m.analysis.compose = { stage: 'confirm', awaiting: 'confirmation', trace: { system: 's', user_payload: 'p', model: 'm' } };
  await turn('msg_sug_c', { metaJson: JSON.stringify(m), at: Date.now() + 20_000 });
  const r = await api('/playground/turns/msg_sug_c/alternatives', { method: 'POST', as: 'trainer', body: {} });
  assert.equal(r.status, 409);
});
