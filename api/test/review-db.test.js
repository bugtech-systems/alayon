// Review: one inbox (Studio v2 §5, §7) over HTTP against Postgres, with a stubbed draft model.
// Training proposals with a typed procedure, improvements to a close intent, removing turns
// from learning, "Learned as", and approving with a typed procedure.
// Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL (api-test).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_review_inbox';
const TABLES = ['ai_review_done', 'ai_learning_exclusions', 'ai_training', 'ai_message_feedback', 'ai_reply_drafts',
  'ai_procedure_steps', 'ai_procedures', 'ai_intent_versions', 'ai_intent_proposals', 'ai_messages', 'ai_sessions', 'ai_intents', 'ai_settings'];

const MODEL_DRAFT = {
  name: 'refill_schedule', title: 'Schedule a refill',
  description: 'Customer wants a refill delivered on a chosen day. The agent collects quantity and day, then places the order.',
  scope: 'orders', flow_mode: 'guided',
  examples: ['refill po sa Sabado', 'pa-deliver ng 3 galon bukas', 'schedule refill next week'],
  slot_schema: [
    { name: 'quantity', type: 'integer', label: 'Quantity', prompt: 'Ilang galon po?', required: true },
    { name: 'schedule', type: 'date', label: 'Day', prompt: 'Kailan po ang delivery?', required: true },
  ],
  tool_name: 'order_create', tool_payload_map: {},
  confirmation_template: 'Itutuloy ko po ba ang {{slots.quantity}} galon sa {{slots.schedule}}?',
  response_template: '{{did | join}}. {{answer}}',
  procedure_steps: [{ instruction: 'Check what is in stock', tool: 'inventory_levels' }, { instruction: 'Create the order after the customer confirms', tool: 'order_create' }],
};

let admin; let db; let server; let base; let signJwt; let draftModel; let activate;

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  process.env.JWT_SECRET ||= 'review-inbox-test-'.padEnd(48, 'r');
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:9';
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1,$1,0,0) ON CONFLICT DO NOTHING`, [T]);
  await admin.query(`INSERT INTO ai_settings (id, tenant_id, created_at, updated_at) VALUES ($1,$2,0,0) ON CONFLICT DO NOTHING`, [`set_${T}`, T]);
  await admin.query(`INSERT INTO ai_intents (id, tenant_id, name, scope, description, examples, slot_schema, is_active, status, version, created_at, updated_at)
                     VALUES ('int_rv_order', $1, 'order_create', 'orders', 'Place a water order', '["order po ng 2 galon"]'::jsonb,
                             '[{"name":"quantity","type":"integer","required":true}]'::jsonb, TRUE, 'active', 1, 0, 0)`, [T]);
  // One conversation: two turns. Memory was learned from the first reply.
  await admin.query(`INSERT INTO ai_sessions (id, tenant_id, created_at, updated_at) VALUES ('ses_rv', $1, 0, 0)`, [T]);
  const msg = (id, dir, text, parent, at) => admin.query(
    `INSERT INTO ai_messages (id, tenant_id, session_id, parent_id, direction, message, intent, meta, created_at, updated_at)
     VALUES ($1,$2,'ses_rv',$3,$4,$5,'order_create','{"loop":{"channel":"playground"}}'::jsonb,$6,$6)`, [id, T, parent, dir, text, at]);
  await msg('m_rv_in1', 'in', 'pwede po magpa-schedule ng refill sa Sabado', null, 1000);
  await msg('m_rv_out1', 'out', 'Sige po, ilang galon?', 'm_rv_in1', 1001);
  await msg('m_rv_in2', 'in', '3 galon po', null, 2000);
  await msg('m_rv_out2', 'out', 'Noted po.', 'm_rv_in2', 2001);
  await admin.query(`INSERT INTO ai_training (id, tenant_id, intent, user_text, response_text, source, source_message_id, created_at, updated_at)
                     VALUES ('trn_rv_1', $1, 'order_create', 'pwede po magpa-schedule ng refill', 'Sige po', 'review', 'm_rv_out1', 0, 0)`, [T]);
  await admin.query(`INSERT INTO ai_intent_proposals (id, tenant_id, status, utterance, session_id, message_id, created_at, updated_at)
                     VALUES ('prp_rv_turn', $1, 'pending', 'pwede po magpa-schedule ng refill sa Sabado', 'ses_rv', 'm_rv_in1', 10, 10)`, [T]);
  await admin.query(`INSERT INTO ai_intent_proposals (id, tenant_id, source, origin, kind, pick, message_id, session_id, utterance, intent_name, created_at, updated_at)
                     VALUES ('sug_rv', $1, 'suggestion', 'person', 'phrasing', 'intent_example', 'm_rv_out2', 'ses_rv', '3 galon po', 'order_create', 20, 20)`, [T]);
  await admin.query(`INSERT INTO ai_reply_drafts (id, tenant_id, user_text, draft_reply, predicted_intent, created_at, updated_at)
                     VALUES ('drf_rv', $1, 'may delivery ba bukas?', 'Opo, meron.', 'order_create', 30, 30)`, [T]);
  await admin.query(`INSERT INTO ai_message_feedback (id, tenant_id, message_id, session_id, feedback, created_at, updated_at)
                     VALUES ('fb_rv', $1, 'm_rv_out2', 'ses_rv', 'down', 40, 40)`, [T]);
  db = await import('../src/db.js');
  draftModel = await import('../src/learning/draftModel.js');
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

test('the inbox lists every source in one shape, with counts to filter by', { skip }, async () => {
  const r = await (await api('/review/inbox', { role: 'trainer' })).json();
  const sources = new Set(r.items.map((i) => i.source));
  for (const s of ['unplaced', 'held', 'pick', 'rating']) assert.ok(sources.has(s), `has ${s}`);
  assert.ok(r.items.every((i) => i.status === 'open' && i.id && i.title && i.ref?.id));
  assert.equal(r.counts.source.held, 1);
  const held = await (await api('/review/inbox?source=held')).json();
  assert.deepEqual(held.items.map((i) => i.ref.id), ['drf_rv']);
  assert.equal(held.items[0].reply, 'Opo, meron.');
});

test('marking an item done takes it off the open list; opening it again brings it back', { skip }, async () => {
  const body = (done) => ({ role: 'trainer', method: 'POST', body: { ids: ['held:drf_rv'], done } });
  assert.equal((await (await api('/review/items/done', body(true))).json()).changed, 1);
  const open = await (await api('/review/inbox?source=held')).json();
  assert.equal(open.items.length, 0);
  const done = await (await api('/review/inbox?source=held&status=done')).json();
  assert.deepEqual(done.items.map((i) => i.ref.id), ['drf_rv']);
  assert.equal(done.items[0].done_by, 'trainer');
  assert.equal((await (await api('/review/items/done', body(false))).json()).changed, 1);
  assert.equal((await (await api('/review/inbox?source=held')).json()).items.length, 1);
});

test('removing a turn switches off what was learned from it and closes its proposals and picks', { skip }, async () => {
  assert.equal((await api('/review/turns/m_rv_out1/exclude', { role: 'cashier', method: 'POST', body: { excluded: true } })).status, 403);
  const out = await (await api('/review/turns/m_rv_out1/exclude', { role: 'trainer', method: 'POST', body: { excluded: true, reason: 'test noise' } })).json();
  assert.deepEqual([out.messages, out.memory, out.proposals], [2, 1, 1], 'the reply and its customer message');
  const trn = (await admin.query(`SELECT is_active FROM ai_training WHERE id = 'trn_rv_1'`)).rows[0];
  assert.equal(trn.is_active, false);
  assert.equal((await admin.query(`SELECT status FROM ai_intent_proposals WHERE id = 'prp_rv_turn'`)).rows[0].status, 'rejected');
  const turns = (await (await api('/review/sessions/ses_rv/turns')).json()).turns;
  assert.deepEqual(turns.filter((t) => t.excluded).map((t) => t.id).sort(), ['m_rv_in1', 'm_rv_out1']);
  const sessions = (await (await api('/review/sessions')).json()).rows;
  assert.deepEqual(sessions.find((s) => s.id === 'ses_rv'), { ...sessions.find((s) => s.id === 'ses_rv'), turns: 2, excluded: 1 });

  // A removed turn never becomes a proposal or a pick.
  const { recordProposal } = await import('../src/learning/proposals.js');
  assert.equal(await db.withTenant(T, () => recordProposal({ utterance: 'something new', messageId: 'm_rv_in1' })), null);
  assert.equal((await api('/messages/m_rv_out1/suggestions', { role: 'trainer', method: 'POST', body: { kind: 'intent_example', intent: 'order_create' } })).status, 409);

  // Putting it back switches the memory on again.
  const back = await (await api('/review/turns/m_rv_out1/exclude', { role: 'trainer', method: 'POST', body: { excluded: false } })).json();
  assert.equal(back.memory, 1);
  assert.equal((await admin.query(`SELECT is_active FROM ai_training WHERE id = 'trn_rv_1'`)).rows[0].is_active, true);
  // A whole session at once.
  const all = await (await api('/review/sessions/ses_rv/exclude', { role: 'trainer', method: 'POST', body: { excluded: true } })).json();
  assert.equal(all.messages, 4);
  assert.equal(all.picks, 1);
  await api('/review/sessions/ses_rv/exclude', { role: 'trainer', method: 'POST', body: { excluded: false } });
});

let proposalId;

test('proposing from chosen turns drafts an intent with a typed procedure and cites the turns', { skip }, async () => {
  draftModel.setDraftLlm(async () => ({ text: JSON.stringify(MODEL_DRAFT), model: 'stub' }));
  const r = await api('/review/propose', { role: 'trainer', method: 'POST', body: { message_ids: ['m_rv_out1', 'm_rv_in2'] } });
  assert.equal(r.status, 201);
  const out = await r.json();
  proposalId = out.id;
  const p = out.proposal;
  assert.equal(p.kind, 'new_intent');
  assert.equal(p.name, 'refill_schedule');
  assert.deepEqual(p.evidence.message_ids, ['m_rv_in1', 'm_rv_in2']);
  assert.equal(p.goal, 'Customer wants a refill delivered on a chosen day.');
  assert.deepEqual(p.procedure.steps.map((s) => [s.action, s.slot || s.tool || null]), [
    ['ask', 'quantity'], ['ask', 'schedule'], ['tool', 'inventory_levels'], ['confirm', null], ['tool', 'order_create'], ['respond', null],
  ]);
  assert.deepEqual(p.procedure.steps[4].args_map, { quantity: '{{slots.quantity}}', schedule: '{{slots.schedule}}' });
  assert.equal(p.response_template, '{{did | join}}. {{answer}}');
  const inbox = await (await api('/review/inbox?source=training')).json();
  assert.ok(inbox.items.some((i) => i.ref.id === proposalId && i.title === 'New intent: refill_schedule' && i.drafted));
});

test('a message close to an existing intent proposes an improvement to it', { skip }, async () => {
  await admin.query(`INSERT INTO ai_intent_proposals (id, tenant_id, status, utterance, top_candidates, created_at, updated_at)
                     VALUES ('prp_rv_close', $1, 'pending', 'pa-order po ng 5 galon slim', '[{"intent":"order_create","score":0.31}]'::jsonb, 50, 50)`, [T]);
  const out = await (await api('/review/proposals/prp_rv_close/draft', { role: 'trainer', method: 'POST' })).json();
  assert.equal(out.proposal.kind, 'improvement');
  assert.equal(out.proposal.target_intent, 'order_create');
  assert.ok(out.proposal.change.add_phrasings.includes('pa-order po ng 5 galon slim'));
  assert.deepEqual(out.proposal.change.add_slots.map((s) => s.name), ['schedule'], 'quantity is already on the intent');
  assert.equal(out.proposal.procedure.intent, 'order_create');
});

test('"Learned as" is the model\'s own words, or a plain restatement without it', { skip }, async () => {
  draftModel.setDraftLlm(async () => ({ text: 'When a customer wants a refill on a set day, I ask how many gallons and which day, check stock, and confirm before I place the order.', model: 'stub' }));
  const said = await (await api(`/review/proposals/${proposalId}/learned-as`, { role: 'trainer', method: 'POST', body: {} })).json();
  assert.equal(said.drafted_by, 'model');
  assert.match(said.text, /^When a customer wants a refill/);
  draftModel.setDraftLlm(async () => { throw new Error('model down'); });
  const plain = await (await api(`/review/proposals/${proposalId}/learned-as`, { role: 'trainer', method: 'POST', body: {} })).json();
  assert.equal(plain.drafted_by, 'baseline');
  assert.match(plain.text, /I ask for the quantity, then the schedule\./);
  assert.match(plain.text, /confirm before order_create, after checking with inventory_levels/);
  const bad = await api(`/review/proposals/${proposalId}/learned-as`, { role: 'trainer', method: 'POST', body: { procedure: { goal: 'g', steps: [{ action: 'ask', instruction: 'Ask' }] } } });
  assert.equal(bad.status, 400);
});

test('approving with a typed procedure saves it with the reviewed "Learned as" text', { skip }, async () => {
  const p = (await admin.query(`SELECT suggested FROM ai_intent_proposals WHERE id = $1`, [proposalId])).rows[0].suggested;
  const body = { ...p.intent_draft.draft, procedure: p.proposal.procedure, learned_as: 'I schedule refills: quantity, day, stock, yes, order.' };
  assert.equal((await api(`/learning/proposals/${proposalId}/approve?wait=1`, { role: 'trainer', method: 'POST', body })).status, 403);
  const res = await api(`/learning/proposals/${proposalId}/approve?wait=1`, { method: 'POST', body });
  const out = await res.json();
  assert.equal(res.status, 200, JSON.stringify(out));
  const proc = (await admin.query(`SELECT id, learned_as, status FROM ai_procedures WHERE id = $1`, [out.procedure_id])).rows[0];
  assert.equal(proc.learned_as, body.learned_as);
  const steps = (await admin.query(`SELECT action, slot, tool_name FROM ai_procedure_steps WHERE procedure_id = $1 ORDER BY step_no`, [proc.id])).rows;
  assert.deepEqual(steps.map((s) => s.action), ['ask', 'ask', 'tool', 'confirm', 'tool', 'respond']);
  const approved = await (await api('/review/inbox?source=training&status=approved')).json();
  assert.ok(approved.items.some((i) => i.ref.id === proposalId));
});

test('a rejected message is not proposed again for 30 days', { skip }, async () => {
  assert.equal((await api('/learning/proposals/prp_rv_close/reject', { role: 'trainer', method: 'POST', body: { note: 'not a thing' } })).status, 200);
  const { recordProposal } = await import('../src/learning/proposals.js');
  assert.equal(await db.withTenant(T, () => recordProposal({ utterance: 'Pa-order po ng 5 galon SLIM' })), null);
  assert.ok(await db.withTenant(T, () => recordProposal({ utterance: 'pa-order po ng 6 galon slim' })));
});
