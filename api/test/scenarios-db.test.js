// Store scenarios and goal simulations against Postgres: CRUD, tenant isolation, roles, and
// a simulation that stops at the confirmation question without sending a yes.
// Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL (api-test).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_scn_test';
const OTHER = 'tnt_scn_other';
const TABLES = ['ai_scenarios', 'ai_personas', 'ai_eval_runs', 'ai_sessions', 'tenant_users'];
const USERS = ['u_scn', 'u_scn_o', 'u_scn_c'];

let admin; let db; let sim; let server; let base; let signJwt;

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  process.env.JWT_SECRET ||= 'scn-test-secret-'.padEnd(48, 'c');
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:9';
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  for (const t of [T, OTHER]) {
    await admin.query(`INSERT INTO tenants (id, name, settings, created_at, updated_at) VALUES ($1,$1,'{}',0,0) ON CONFLICT DO NOTHING`, [t]);
  }
  await admin.query(`INSERT INTO users (id, username, role, created_at, updated_at) VALUES ('u_scn','u_scn','trainer',0,0), ('u_scn_o','u_scn_o','owner',0,0), ('u_scn_c','u_scn_c','cashier',0,0) ON CONFLICT DO NOTHING`);
  await admin.query(`INSERT INTO tenant_users (id, tenant_id, user_id, role, created_at, updated_at)
                     VALUES ('tu_scn',$1,'u_scn','trainer',0,0), ('tu_scn_o',$2,'u_scn_o','owner',0,0), ('tu_scn_c',$1,'u_scn_c','cashier',0,0) ON CONFLICT DO NOTHING`, [T, OTHER]);
  db = await import('../src/db.js');
  sim = await import('../src/evals/simulate.js');
  ({ signJwt } = await import('../src/auth/tokens.js'));
  const { createApp } = await import('../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  sim?.setSimulationTurn(null);
  server?.close();
  for (const t of [T, OTHER]) {
    for (const table of TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [t]).catch(() => {});
    await admin.query(`DELETE FROM tenants WHERE id = $1`, [t]);
  }
  await admin.query(`DELETE FROM users WHERE id = ANY($1)`, [USERS]);
  await admin.end();
  await db.pool.end();
  const { closeRedis } = await import('../src/runtime/redis.js');
  await closeRedis();
  setTimeout(() => process.exit(0), 100).unref();
});

const TOKENS = {
  trainer: { sub: 'u_scn', role: 'trainer', tenant_id: T, username: 'u_scn' },
  other: { sub: 'u_scn_o', role: 'owner', tenant_id: OTHER, username: 'u_scn_o' },
  cashier: { sub: 'u_scn_c', role: 'cashier', tenant_id: T, username: 'u_scn_c' },
};
const api = (p, { method = 'GET', body, as = 'trainer' } = {}) => fetch(`${base}/api${p}`, {
  method,
  headers: { 'content-type': 'application/json', authorization: `Bearer ${signJwt(TOKENS[as])}` },
  body: body ? JSON.stringify(body) : undefined,
});

const SCENARIO = {
  title: 'Regular orders 2 slim for tomorrow',
  turns: ['Order po ng tubig'],
  goal: { reach_awaiting: 'confirmation', reach_intent: 'order_create', with_slots: { quantity: 2 } },
  modes: ['strict', 'open'],
};

test('a trainer creates, edits and deletes store scenarios and personas; a cashier cannot', { skip }, async () => {
  const p = await api('/scenarios/personas', { method: 'POST', body: { label: 'Regular', answers: { quantity: 2, product: 'slim' } } });
  const persona = (await p.json()).persona;
  assert.equal(p.status, 201);
  const c = await api('/scenarios/custom', { method: 'POST', body: { ...SCENARIO, persona_id: persona.id } });
  const made = await c.json();
  assert.equal(c.status, 201, JSON.stringify(made));
  assert.deepEqual(made.scenario.modes, ['strict', 'open']);

  const e = await api(`/scenarios/custom/${made.scenario.id}`, { method: 'PATCH', body: { goal: { ...SCENARIO.goal, max_turns: 5 } } });
  assert.equal((await e.json()).scenario.goal.max_turns, 5);

  const bad = await api('/scenarios/custom', { method: 'POST', body: { ...SCENARIO, goal: { with_slots: { quantity: 2 } } } });
  assert.equal(bad.status, 400);
  assert.equal((await api('/scenarios/custom', { method: 'POST', as: 'cashier', body: SCENARIO })).status, 403);

  const list = await (await api('/scenarios/custom')).json();
  assert.equal(list.scenarios.length, 1);
  assert.equal((await api(`/scenarios/custom/${made.scenario.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await (await api('/scenarios/custom')).json()).scenarios.length, 0);
});

test('another store never sees or runs these scenarios', { skip }, async () => {
  const c = await (await api('/scenarios/custom', { method: 'POST', body: SCENARIO })).json();
  const theirs = await (await api('/scenarios/custom', { as: 'other' })).json();
  assert.equal(theirs.scenarios.length, 0);
  assert.equal((await (await api('/scenarios/personas', { as: 'other' })).json()).personas.length, 0);
  const run = await api('/scenarios/simulate', { method: 'POST', as: 'other', body: { scenario_ids: [c.scenario.id] } });
  assert.equal(run.status, 404);
});

test('a simulation answers from the persona and stops at the confirmation question', { skip }, async () => {
  const sent = [];
  sim.setSimulationTurn(async ({ text, overrides, channel }) => {
    sent.push({ text, channel, mode: overrides.strict_grounding ? 'strict' : overrides.train_mode });
    if (sent.length === 1) {
      return { ok: true, reply: 'Ilan po at anong klase?', intent: 'order_create', stage: 'ask', awaiting: 'slot',
        outbound: { id: 'm1', meta: { loop: { outcome: { requested_slots: ['quantity', 'product'] }, tools: [] } } } };
    }
    return { ok: true, reply: '2 slim, PHP 60 po. Itutuloy ko na po ba?', intent: 'order_create', stage: 'confirm', awaiting: 'confirmation',
      slots: { quantity: 2, product: 'slim' },
      session: { pending_action: { intent: 'order_create', tool: 'order.create', args: { quantity: 2 } } },
      outbound: { id: 'm2', meta: { loop: { tools: [{ tool: 'order.preview', ok: true, write: false }] } } } };
  });
  const out = await db.withTenant(T, () => sim.simulateOne(SCENARIO, 'open', { persona: { label: 'Regular', answers: { quantity: 2, product: 'slim' } } }));
  assert.equal(out.status, 'reached', JSON.stringify(out));
  assert.deepEqual(sent.map((s) => s.text), ['Order po ng tubig', 'quantity: 2\nproduct: slim']);
  assert.ok(sent.every((s) => s.channel === 'simulation'));
  assert.equal(out.clarifications, 1);
  assert.deepEqual(out.path, ['order_create', 'order_create']);
  const ses = await admin.query(`SELECT tags FROM ai_sessions WHERE id = $1`, [out.session_id]);
  assert.deepEqual(ses.rows[0].tags, ['simulation']);
});

test('a simulation without the details it needs stops and says why', { skip }, async () => {
  sim.setSimulationTurn(async () => ({ ok: true, reply: 'Kailan po?', intent: 'order_create', stage: 'ask', awaiting: 'slot',
    outbound: { meta: { loop: { outcome: { requested_slots: ['schedule'] }, tools: [] } } } }));
  const out = await db.withTenant(T, () => sim.simulateOne(SCENARIO, 'strict', { persona: { answers: { quantity: 2 } } }));
  assert.equal(out.status, 'missed');
  assert.match(out.reason, /no answer for schedule/);
  assert.equal(out.turns.length, 1);
});

test('a confirmation that comes before the goal is never answered', { skip }, async () => {
  let calls = 0;
  sim.setSimulationTurn(async () => {
    calls += 1;
    return { ok: true, reply: '3 slim po. Itutuloy?', intent: 'order_create', awaiting: 'confirmation', slots: { quantity: 3 },
      session: { pending_action: { intent: 'order_create', tool: 'order.create', args: { quantity: 3 } } },
      outbound: { meta: { loop: { tools: [] } } } };
  });
  const out = await db.withTenant(T, () => sim.simulateOne({ ...SCENARIO, turns: ['Order po', 'bukas po'] }, 'open', { persona: null }));
  assert.equal(calls, 1);
  assert.equal(out.status, 'missed');
  assert.match(out.reason, /asked to confirm/);
  assert.deepEqual(out.goal_check.slots, [{ slot: 'quantity', want: 2, got: 3, ok: false }]);
});
