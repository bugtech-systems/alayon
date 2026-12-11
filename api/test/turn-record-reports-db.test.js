// Pins what the agent-loop reports return for a fixed set of Turns, so the reports can move
// onto the Turn record module without changing their answers. Turns on customer Channels
// (sms, web chat) sit in one window and must report the same before and after the move; the
// counting rules (test Channels and superseded replies left out) are checked separately.
// Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL.
// Refresh the snapshot on purpose with TURN_PIN_WRITE=1.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_turn_record_pin';
const SNAPSHOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'turn-record-reports.json');

const PIN_FROM = Date.UTC(2001, 0, 1);       // window of customer-Channel Turns only
const PIN_TO = PIN_FROM + 3 * 86_400_000;
const RULES_FROM = Date.UTC(2002, 0, 1);     // window for the counting rules
const RULES_TO = RULES_FROM + 86_400_000;

let admin; let db; let server; let base; let signJwt; let buildLoopRecord;

const trace = ({ intent, confidence = 0.8, action = 'respond', notes = '', mode = 'off', strict = false, guard = {}, pending = null,
  confirm = {}, pipeline = true, plan = null }) => ({
  overrides: { train_mode: mode, strict_grounding: strict },
  pipeline: pipeline ? [
    { stage: 'context', ms: 5, outcome: { flow: 'open', context: 'session' } },
    { stage: 'understand', ms: 40, outcome: { action, confidence } },
    { stage: 'plan', ms: 3, outcome: { action } },
    { stage: 'process', ms: 20, outcome: { tools: [] } },
    { stage: 'respond', ms: 300, outcome: { stage: 'respond' } },
    { stage: 'guard', ms: 1, outcome: { dropped: guard.dropped ? 1 : 0 } },
    { stage: 'next', ms: 1, outcome: { next_intent: null } },
  ] : undefined,
  stages: {
    classification: { model: 'qwen', parsed: { intent, confidence, action, notes }, candidates: [{ name: intent, score: confidence }] },
    retrieval: { promoted_count: 1, knowledge_count: 2, example_count: 3, results: { promoted: [{ score: 0.9 }] } },
    flow: { mode: 'open', allowed: [intent] },
    compose: { model: 'qwen', grounding: { checked: true, ok: !guard.blocked, failed_write: guard.failedWrite || false } },
    confirmation: confirm,
    pending,
    response_plan: plan,
    guard: guard.dropped ? { dropped: [{ label: 'Price', value: '150', reason: 'not_in_source' }] } : undefined,
  },
});

/** One outbound Turn and its inbound message. */
const TURNS = [
  { id: 'tp_1', session: 'ses_tp_a', at: PIN_FROM + 1_000, channel: 'sms', intent: 'order_create', stage: 'respond', in: 'Order po ng 2 galon',
    reply: 'Sige po, 2 galon. Itutuloy ko na po?', awaiting: 'confirmation', feedback: 'up',
    t: trace({ intent: 'order_create', confirm: { required: true, awaiting: true, tool: 'order_create' } }),
    tools: [{ tool: 'product.search', ok: true, ms: 120 }] },
  { id: 'tp_2', session: 'ses_tp_a', at: PIN_FROM + 2_000, channel: 'sms', intent: 'order_create', stage: 'respond', in: 'Oo, tuloy po',
    reply: 'Naipasok na po ang order #1042.', feedback: { feedback: 'down' },
    t: trace({ intent: 'order_create', pending: { action: 'proceed' }, confirm: { approved: true, tool: 'order_create' },
      plan: { did: ['Created your order'], found: [{ label: 'Order', value: '#1042', source: 'tool:order_create' }] } }),
    tools: [{ tool: 'order_create', ok: true, write: true, ms: 400, result: { order: 1042 } }] },
  { id: 'tp_3', session: 'ses_tp_b', at: PIN_FROM + 90_000_000, channel: 'chat', intent: 'price_check', stage: 'respond', in: 'Magkano refill?',
    reply: 'Refill is 30 pesos.', t: trace({ intent: 'price_check', confidence: 0.55, notes: 'promoted_override', strict: true, guard: { dropped: true } }),
    tools: [{ tool: 'product.list', ok: false, error: { code: 'TIMEOUT', message: 'POS timed out' }, ms: 5000 }] },
  { id: 'tp_4', session: 'ses_tp_b', at: PIN_FROM + 90_001_000, channel: 'chat', intent: 'fallback', stage: 'fallback', in: 'asdf qwer',
    reply: 'Pasensya na po, hindi ko po naintindihan.', feedback: 'correction',
    t: trace({ intent: 'fallback', confidence: 0.1, action: 'fallback', mode: 'free', guard: { blocked: true } }), tools: [] },
  { id: 'tp_5', session: 'ses_tp_c', at: PIN_FROM + 180_000_000, channel: 'studio', intent: 'account_balance', stage: 'respond',
    in: 'What is my balance?', reply: 'Your balance is 250 pesos.', awaiting: 'slot',
    t: trace({ intent: 'account_balance', mode: 'guided', pipeline: false }), tools: [{ tool: 'customer.balance', ok: true, ms: 80 }] },
  // An older record without a Channel or pipeline, as written before both existed.
  { id: 'tp_6', session: 'ses_tp_c', at: PIN_FROM + 180_001_000, channel: null, intent: 'greeting', stage: 'respond', in: 'hello',
    reply: 'Hello po!', t: trace({ intent: 'greeting', pipeline: false }), tools: [] },
];

/** Turns for the counting rules: one per Channel, plus a rerun that supersedes a web chat reply. */
const RULE_TURNS = ['sms', 'chat', 'studio', 'playground', 'simulation', 'eval', null].map((channel, i) => ({
  id: `tr_${channel || 'none'}`, session: `ses_tr_${i}`, at: RULES_FROM + i * 1000, channel, intent: 'greeting', stage: 'respond',
  in: 'hi', reply: 'Hello po!', t: trace({ intent: 'greeting' }), tools: [],
}));
RULE_TURNS.push(
  { id: 'tr_chat_old', session: 'ses_tr_rerun', at: RULES_FROM + 10_000, channel: 'chat', intent: 'greeting', stage: 'respond', in: 'hey',
    reply: 'Hi!', t: trace({ intent: 'greeting' }), tools: [], superseded: 'tr_chat_new' },
  { id: 'tr_chat_new', session: 'ses_tr_rerun', at: RULES_FROM + 11_000, channel: 'chat', intent: 'greeting', stage: 'respond', in: 'hey',
    reply: 'Hello po!', t: trace({ intent: 'greeting' }), tools: [] },
);

async function insertTurn(turn) {
  await admin.query(`INSERT INTO ai_sessions (id, tenant_id, created_at, updated_at) VALUES ($1, $2, 0, 0) ON CONFLICT DO NOTHING`, [turn.session, T]);
  const loop = buildLoopRecord({
    trace: turn.t, timings: { total: 900, customer: 10, retrieve: 50, classify: 200, agent: 300, compose: 300, persist: 20 },
    toolRuns: turn.tools, userText: turn.in, reply: turn.reply, stage: turn.stage, awaiting: turn.awaiting || null,
    intent: turn.intent, confidence: turn.t.stages.classification.parsed.confidence, channel: turn.channel,
  });
  if (turn.channel == null) delete loop.channel;
  const meta = { trace_id: `trc_${turn.id}`, mode: 'langchain_agent', loop, ...(turn.feedback ? { feedback: turn.feedback } : {}),
    ...(turn.superseded ? { superseded_by: turn.superseded, superseded_reason: 'rerun_intent' } : {}) };
  await admin.query(
    `INSERT INTO ai_messages (id, tenant_id, session_id, direction, message, intent, stage, meta, created_at, updated_at)
     VALUES ($1, $2, $3, 'in', $4, NULL, NULL, '{}'::jsonb, $5, $5)`, [`${turn.id}_in`, T, turn.session, turn.in, turn.at - 500]);
  await admin.query(
    `INSERT INTO ai_messages (id, tenant_id, session_id, direction, message, intent, stage, parent_id, meta, created_at, updated_at)
     VALUES ($1, $2, $3, 'out', $4, $5, $6, $7, $8::jsonb, $9, $9)`,
    [turn.id, T, turn.session, turn.reply, turn.intent, turn.stage, `${turn.id}_in`, JSON.stringify(meta), turn.at]);
}

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  process.env.JWT_SECRET ||= 'turn-record-test-secret-'.padEnd(48, 'p');
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:9';
  // Loaded after DATABASE_URL is set: the record builder pulls in the app config.
  ({ buildLoopRecord } = await import('../src/langchain/loopRecord.js'));
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`DELETE FROM ai_messages WHERE tenant_id = $1`, [T]);
  await admin.query(`DELETE FROM ai_sessions WHERE tenant_id = $1`, [T]);
  await admin.query(`INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1,$1,0,0) ON CONFLICT DO NOTHING`, [T]);
  for (const turn of [...TURNS, ...RULE_TURNS]) await insertTurn(turn);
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
  await admin.query(`DELETE FROM ai_messages WHERE tenant_id = $1`, [T]).catch(() => {});
  await admin.query(`DELETE FROM ai_sessions WHERE tenant_id = $1`, [T]).catch(() => {});
  await admin.query(`DELETE FROM tenants WHERE id = $1`, [T]).catch(() => {});
  await admin.end();
  await db.pool.end();
  const { closeRedis } = await import('../src/runtime/redis.js');
  await closeRedis();
  setTimeout(() => process.exit(0), 100).unref();
});

const get = async (p) => {
  const res = await fetch(`${base}/api${p}`, { headers: { authorization: `Bearer ${signJwt({ sub: 'u_owner', role: 'owner', tenant_id: T, username: 'owner' })}` } });
  assert.equal(res.status, 200, `${p} → ${res.status}`);
  return p.includes('.csv') ? res.text() : res.json();
};
const pin = `from=${PIN_FROM}&to=${PIN_TO}`;
const rules = `from=${RULES_FROM}&to=${RULES_TO}`;

test('agent-loop reports answer the same for a fixed set of customer Turns', { skip }, async () => {
  const summary = await get(`/analytics/loop/summary?${pin}`);
  delete summary.tool_latency; // from the POS tool audit, not from Turns
  const actual = {
    summary,
    stages: await get(`/analytics/loop/stages?${pin}`),
    flows: await get(`/analytics/loop/flows?${pin}`),
    training_intents: (await get(`/analytics/loop/training?${pin}`)).intents,
    turns: await get(`/analytics/loop/turns?${pin}`),
    filtered: {
      tool_failed: (await get(`/analytics/loop/turns?${pin}&tool_failed=true`)).turns.map((t) => t.id),
      strict: (await get(`/analytics/loop/turns?${pin}&mode=strict`)).turns.map((t) => t.id),
      guard: (await get(`/analytics/loop/turns?${pin}&guard=grounding_blocked`)).turns.map((t) => t.id),
      routed_by: (await get(`/analytics/loop/turns?${pin}&routed_by=pending_decision`)).turns.map((t) => t.id),
      tool: (await get(`/analytics/loop/turns?${pin}&tool=order_create`)).turns.map((t) => t.id),
      text: (await get(`/analytics/loop/turns?${pin}&q=galon`)).turns.map((t) => t.id),
      sms: (await get(`/analytics/loop/turns?${pin}&channel=sms`)).turns.map((t) => t.id),
    },
    one: await get('/analytics/loop/turns/tp_2'),
    csv: await get(`/analytics/loop/export.csv?${pin}`),
  };
  const json = JSON.parse(JSON.stringify(actual));
  if (process.env.TURN_PIN_WRITE === '1' || !fs.existsSync(SNAPSHOT)) {
    fs.mkdirSync(path.dirname(SNAPSHOT), { recursive: true });
    fs.writeFileSync(SNAPSHOT, `${JSON.stringify(json, null, 2)}\n`);
    return;
  }
  const expected = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'));
  for (const key of Object.keys(expected)) assert.deepEqual(json[key], expected[key], `report ${key} changed`);
});

test('only Turns on customer Channels count, and a superseded reply does not', { skip }, async () => {
  const counted = (await get(`/analytics/loop/turns?${rules}`)).turns.map((t) => t.id).sort();
  assert.deepEqual(counted, ['tr_chat', 'tr_chat_new', 'tr_none', 'tr_sms', 'tr_studio']);
  assert.equal((await get(`/analytics/loop/summary?${rules}`)).totals.turns, 5);
});

test('asking for a test Channel or a session shows its Turns', { skip }, async () => {
  assert.deepEqual((await get(`/analytics/loop/turns?${rules}&channel=playground`)).turns.map((t) => t.id), ['tr_playground']);
  assert.deepEqual((await get(`/analytics/loop/turns?${rules}&session_id=ses_tr_rerun`)).turns.map((t) => t.id).sort(), ['tr_chat_new', 'tr_chat_old']);
});

test('a Turn is served as Studio shows it', { skip }, async () => {
  const { turn } = await get('/analytics/loop/turns/tp_2/view');
  assert.equal(turn.channel, 'sms');
  assert.equal(turn.counted, true);
  assert.equal(turn.outcome, 'answered');
  assert.equal(turn.rating, 'bad');
  assert.equal(turn.user_text, 'Oo, tuloy po');
  assert.deepEqual(turn.tools, [{ tool: 'order_create', ok: true, write: true, error: null, ms: 400 }]);
  assert.deepEqual(turn.stages.map((s) => s.stage), ['context', 'understand', 'plan', 'process', 'respond', 'guard', 'next']);
  assert.equal(turn.stages.find((s) => s.stage === 'guard').label, 'reply kept');
  // A rerun's earlier reply and a test Channel's Turn say they don't count.
  assert.equal((await get('/analytics/loop/turns/tr_chat_old/view')).turn.counted, false);
  assert.equal((await get('/analytics/loop/turns/tr_playground/view')).turn.counted, false);
  // A record from before Channels and pipelines still reads.
  const old = (await get('/analytics/loop/turns/tp_6/view')).turn;
  assert.equal(old.channel, null);
  assert.equal(old.counted, true);
  assert.deepEqual(old.stages, []);
});

test('what happens to a sent Turn is recorded on it, and a Rating reaches the reports', { skip }, async () => {
  const { annotateTurn } = await import('../src/turns/turnRecord.js');
  await db.withTenant(T, async () => {
    await annotateTurn('tr_sms', { rating: { value: 'up', at: RULES_FROM + 50_000 } }, { updatedAt: RULES_FROM + 50_000 });
    // A rerun that produced no reply supersedes nothing.
    await annotateTurn('tr_chat', { superseded: { by: null, reason: 'rerun_intent' }, alternatives: [{ id: 'a1', text: 'Hi po' }] });
    await annotateTurn('tr_chat', { pickedAlternative: 'a1' });
  });
  await assert.rejects(annotateTurn('tr_sms', { colour: 'red' }), /unknown annotation colour/);
  const { rows: [m] } = await admin.query(`SELECT meta FROM ai_messages WHERE id = 'tr_chat'`);
  assert.equal(m.meta.superseded_by, undefined);
  assert.equal(m.meta.picked_alternative, 'a1');
  assert.ok(m.meta.loop, 'the record written at send time stays');
  const summary = await get(`/analytics/loop/summary?${rules}`);
  assert.equal(summary.totals.rated_good, 1);
  assert.equal(summary.totals.turns, 5);
  assert.equal((await get('/analytics/loop/turns/tr_sms/view')).turn.rating, 'good');
});

test('day buckets follow the viewer\'s clock', { skip }, async () => {
  const utc = await get(`/analytics/loop/summary?${pin}`);
  assert.deepEqual(utc.series.map((s) => s.bucket), [PIN_FROM, PIN_FROM + 86_400_000, PIN_FROM + 2 * 86_400_000]);
  // UTC-10: the first Turn (00:00:01 UTC on Jan 1) was 14:00 on Dec 31 there.
  const hawaii = await get(`/analytics/loop/summary?${pin}&tz=-600`);
  const localMidnight = (y, m, d) => Date.UTC(y, m, d) + 600 * 60_000;
  assert.equal(hawaii.series[0].bucket, localMidnight(2000, 11, 31));
  assert.equal(hawaii.series.reduce((n, s) => n + s.turns, 0), 6);
});

test('a rerun\'s replaced reply is not the intent a transition came from', { skip }, async () => {
  const summary = await get(`/analytics/loop/summary?${rules}`);
  assert.deepEqual(summary.transitions, []);
});

test('the Training report rates only the Turns its filters cover', { skip }, async () => {
  const rate = (id, feedback, at) => admin.query(
    `INSERT INTO ai_message_feedback (id, tenant_id, message_id, session_id, feedback, created_by, created_at, updated_at)
     SELECT $1, tenant_id, id, session_id, $2, 'u_owner', $3, $3 FROM ai_messages WHERE id = $4`, [`fb_${id}`, feedback, at, id]);
  await admin.query(`DELETE FROM ai_message_feedback WHERE tenant_id = $1`, [T]);
  await rate('tr_playground', 'up', RULES_FROM + 60_000);
  await rate('tr_sms', 'down', RULES_FROM + 60_000);
  const count = (r) => r.feedback.reduce((a, b) => ({ good: a.good + b.good, bad: a.bad + b.bad }), { good: 0, bad: 0 });
  assert.deepEqual(count(await get(`/analytics/loop/training?${rules}`)), { good: 0, bad: 1 });
  assert.deepEqual(count(await get(`/analytics/loop/training?${rules}&channel=all`)), { good: 1, bad: 1 });
  await admin.query(`DELETE FROM ai_message_feedback WHERE tenant_id = $1`, [T]);
});
