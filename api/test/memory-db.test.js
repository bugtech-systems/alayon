// Typed memory against Postgres: the m007 backfill, the memory API, procedures and
// tenant isolation. Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL (api-test).
// A local stub supplies embeddings for retrieval fixtures only.
import test, { before, after } from 'node:test';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_memory_a';
const OTHER = 'tnt_memory_b';
const TABLES = ['ai_training', 'ai_procedure_steps', 'ai_procedures', 'ai_eval_runs', 'ai_custom_tools', 'ai_sessions', 'ai_settings'];
const here = path.dirname(fileURLToPath(import.meta.url));

let admin; let db; let server; let base; let signJwt; let store; let embedServer;
const probeText = 'Sandbox retrieval fixture';
const probeVector = [1, ...Array(767).fill(0)];

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  process.env.JWT_SECRET ||= 'memory-test-secret-'.padEnd(48, 'm');
  embedServer = createServer(async (req, res) => {
    if (req.url?.startsWith('/connector-fixture?')) {
      const { searchParams } = new URL(req.url, 'http://localhost');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ value: searchParams.get('value') }));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/api/embeddings' && body.includes(probeText)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ embedding: probeVector }));
    } else {
      res.writeHead(503).end('No fixture embedding available');
    }
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => embedServer.once('listening', resolve));
  process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${embedServer.address().port}`;
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  for (const t of [T, OTHER]) {
    await admin.query(`INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1,$1,0,0) ON CONFLICT DO NOTHING`, [t]);
    await admin.query(`INSERT INTO ai_settings (id, tenant_id, created_at, updated_at) VALUES ($1,$2,0,0) ON CONFLICT DO NOTHING`, [`set_${t}`, t]);
  }
  db = await import('../src/db.js');
  store = await import('../src/memory/store.js');
  ({ signJwt } = await import('../src/auth/tokens.js'));
  const { createApp } = await import('../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  server?.close();
  embedServer?.close();
  for (const t of [T, OTHER]) {
    for (const table of TABLES) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [t]).catch(() => {});
    await admin.query(`DELETE FROM tenants WHERE id = $1`, [t]);
  }
  await admin.end();
  await db.pool.end();
  const { closeRedis } = await import('../src/runtime/redis.js');
  await closeRedis();
  setTimeout(() => process.exit(0), 100).unref();
});

const api = (p, { role = 'owner', tenant = T, method = 'GET', body } = {}) => fetch(`${base}/api${p}`, {
  method,
  headers: { 'content-type': 'application/json', authorization: `Bearer ${signJwt({ sub: `u_${role}`, role, tenant_id: tenant, username: role })}` },
  body: body ? JSON.stringify(body) : undefined,
});

test('store custom tools execute configured API, MCP, and SQL operations as procedure steps', { skip }, async () => {
  const { withCustomTools } = await import('../src/tools/custom.js');
  const { register, unregister } = await import('../src/tools/index.js');
  const { runProcedure } = await import('../src/langchain/procedureRun.js');
  const { getTool, runTool } = await import('../src/tools/index.js');
  register({
    name: 'test.connector_echo', description: 'Echo a sample argument', args: { value: 'string' },
    handler: async ({ args }) => ({ ok: true, data: { value: args.value } }),
  });
  process.env.CUSTOM_FIXTURE_DB = APP;
  process.env.CUSTOM_FIXTURE_MCP = signJwt({ sub: 'u_owner', role: 'owner', tenant_id: T });
  const args = { value: 'string' };
  process.env.CUSTOM_TOOL_CONNECTORS = JSON.stringify({
    http_fixture: { tenant: T, type: 'api', args, url: `${process.env.OLLAMA_BASE_URL}/connector-fixture` },
    mcp_fixture: { tenant: T, type: 'mcp', args, url: `${base}/mcp`, token_env: 'CUSTOM_FIXTURE_MCP', tool: 'test.connector_echo', mutating: false },
    sql_fixture: { tenant: T, type: 'sql', args, dsn_env: 'CUSTOM_FIXTURE_DB', query: 'SELECT $1::text AS value', parameters: ['value'] },
  });
  try {
    const put = (name, connector, role = 'owner', tenant = T) => api(`/custom-tools/${name}`, {
      role, tenant, method: 'PUT', body: { connector, description: 'Read a sample argument' },
    });
    assert.equal((await put('custom.denied', 'http_fixture', 'trainer')).status, 403);
    assert.equal((await put('custom.denied', 'http_fixture', 'owner', OTHER)).status, 400);
    const connectors = ['http_fixture', 'mcp_fixture', 'sql_fixture'];
    for (const name of connectors) assert.equal((await put(`custom.${name}`, name)).status, 200);
    const catalog = await (await api('/tools')).json();
    assert.equal(catalog.tools.filter(({ name }) => name.startsWith('custom.')).length, 3);
    const other = await (await api('/tools', { tenant: OTHER })).json();
    assert.equal(other.tools.some(({ name }) => name.startsWith('custom.')), false);
    const procedure = { steps: connectors.map((name, i) => ({ no: i + 1, action: 'tool', tool: `custom.${name}`, args_map: { value: 'sample' } })) };
    const result = await db.withTenant(T, () => withCustomTools(() => runProcedure({
      procedure, toolSpec: (name) => getTool(name), callTool: (name, a) => runTool(name, { args: a }),
    })));
    assert.ok(result.toolRuns.every((r) => r.ok), JSON.stringify(result.toolRuns));
    assert.equal(result.toolRuns.length, connectors.length);
    assert.deepEqual(result.toolRuns[0].data, { value: 'sample' });
    assert.match(JSON.stringify(result.toolRuns[1].data), /sample/);
    assert.deepEqual(result.toolRuns[2].data, [{ value: 'sample' }]);
  } finally {
    unregister('test.connector_echo');
    delete process.env.CUSTOM_TOOL_CONNECTORS;
    delete process.env.CUSTOM_FIXTURE_DB;
    delete process.env.CUSTOM_FIXTURE_MCP;
  }
});

test('retrieval preview returns scored matches for the current tenant only', { skip }, async () => {
  for (const tenant of [T, OTHER]) {
    await admin.query(
      `INSERT INTO ai_training (id, tenant_id, kind, scope, user_text, context_text, embedding, is_active, created_at, updated_at)
       VALUES ($1,$2,'rag','general',$3,$3,$4::vector,true,0,0)`,
      [`probe_${tenant}`, tenant, `Fact for ${tenant}`, JSON.stringify(probeVector)]);
  }
  const response = await api('/rag/search', { role: 'trainer', method: 'POST', body: { user_text: probeText, k: 8 } });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.hits.map(({ id, context_text, score }) => ({ id, context_text, score })), [
    { id: `probe_${T}`, context_text: `Fact for ${T}`, score: 1 },
  ]);
});

test('simulation runs are read only by the owning store, and only trainers and up start one', { skip }, async () => {
  const runId = 'simulation_fixture';
  const results = [{ title: 'What-if messages', mode: 'open', status: 'done',
    turns: [{ n: 1, user: 'When do you deliver?', reply: 'We deliver on weekdays.', intent: 'delivery_info', expect_intent: 'delivery_info', matched: true, ms: 25 }] }];
  for (const [id, kind] of [[runId, 'simulation'], ['other_eval_fixture', 'intent-eval']]) {
    await admin.query(
      `INSERT INTO ai_eval_runs (id, tenant_id, kind, status, results, started_at, created_at, updated_at)
       VALUES ($1,$2,$3,'passed',$4::jsonb,1,1,1)`, [id, T, kind, JSON.stringify(results)]);
  }
  const response = await api(`/review/simulations/${runId}`, { role: 'trainer' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).run.results[0].turns[0].reply, 'We deliver on weekdays.');
  assert.equal((await api(`/review/simulations/${runId}`, { tenant: OTHER })).status, 404);
  assert.equal((await api('/review/simulations/other_eval_fixture')).status, 404);
  const start = { method: 'POST', body: { messages: [{ text: 'hi' }] } };
  assert.equal((await api('/review/simulate', { ...start, role: 'cashier' })).status, 403);
  assert.equal((await api('/review/simulate', { method: 'POST', body: { session_id: 'sess_nowhere' } })).status, 404);
  assert.equal((await api('/review/simulate', { method: 'POST', body: {} })).status, 400);
});

test('session context reads the Postgres copy pruned to the turn count, per store, and a reset clears it', { skip }, async () => {
  const accum = { v: 1, turn: 2,
    slots: { quantity: { source: 'customer', turn: 1, intent: 'order_create', at: 1 }, size: { source: 'customer', turn: 2, intent: 'order_create', at: 2 } },
    slot_log: [{ turn: 1, slot: 'quantity', op: 'set', from: null, to: 2, intent: 'order_create' }, { turn: 2, slot: 'size', op: 'set', from: null, to: 'slim', intent: 'order_create' }],
    intents: [{ turn: 1, intent: 'order_create', extracted: { quantity: 2 }, missing: ['size'], outcome: 'awaiting slot', at: 1 },
      { turn: 2, intent: 'order_create', extracted: { size: 'slim' }, missing: [], outcome: 'awaiting confirmation', at: 2 }],
    tools: [{ turn: 1, tool: 'catalog.list', ok: true, write: false, args: {}, error: null, summary: 'items=3 items', data: null, at: 1, fresh_until: 2 }] };
  // Turn 2 was rewound: the session is back at turn 1 and has no size.
  await admin.query(
    `INSERT INTO ai_sessions (id, tenant_id, turn_count, slots, flow_state, created_at, updated_at)
     VALUES ('ses_ctx', $1, 1, $2::jsonb, $3::jsonb, 0, 0)`,
    [T, JSON.stringify({ quantity: 2 }), JSON.stringify({ context: accum })]);
  const response = await api('/sessions/ses_ctx/context', { role: 'trainer' });
  assert.equal(response.status, 200);
  const { source, context } = await response.json();
  assert.equal(source, 'postgres');
  assert.equal(context.session.turn, 2);
  assert.deepEqual(context.slots.values.map((v) => [v.name, v.source]), [['quantity', 'customer']]);
  assert.deepEqual(context.intents.recent.map((f) => f.turn), [1]);
  assert.deepEqual(context.tool_results.map((r) => [r.tool, r.stale]), [['catalog.list', true]]);
  assert.equal((await api('/sessions/ses_ctx/context', { tenant: OTHER })).status, 404);

  assert.equal((await api('/sessions/ses_ctx/reset', { method: 'POST' })).status, 200);
  const after = await (await api('/sessions/ses_ctx/context')).json();
  assert.equal(after.source, 'empty');
  assert.deepEqual([after.context.intents.recent, after.context.tool_results, after.context.slots.values], [[], [], []]);
});

test('m007 backfill types older rows and is safe to run again', { skip }, async () => {
  const rows = [
    ['old_kn', 'rag', 'Open daily from 7 AM', null, null],
    ['old_ex', 'example', 'Nasaan na order ko?', 'Papunta na po.', 'order_status'],
    ['old_ph', 'promoted', 'magkano po isang galon', null, 'product_information'],
    ['old_odd', 'note', 'something else', null, null],
  ];
  for (const [id, kind, user, reply, intent] of rows) {
    await admin.query(
      `INSERT INTO ai_training (id, tenant_id, kind, scope, intent, current_intent, user_text, response_text, created_at, updated_at)
       VALUES ($1,$2,$3,'general',$4,$4,$5,$6,0,0)`, [id, T, kind, intent, user, reply]);
  }
  const sql = fs.readFileSync(path.join(here, '../src/migrations/m007_memory.sql'), 'utf8');
  await admin.query(sql);
  await admin.query(sql); // idempotent
  const got = Object.fromEntries((await admin.query(
    `SELECT id, memory_type, content, metadata FROM ai_training WHERE tenant_id = $1 AND id LIKE 'old_%'`, [T])).rows.map((r) => [r.id, r]));
  assert.equal(got.old_kn.memory_type, 'knowledge');
  assert.equal(got.old_kn.content.fact, 'Open daily from 7 AM');
  assert.equal(got.old_ex.memory_type, 'example');
  assert.equal(got.old_ex.content.reply, 'Papunta na po.');
  assert.equal(got.old_ph.memory_type, 'phrasing');
  assert.equal(got.old_ph.content.intent, 'product_information');
  assert.equal(got.old_odd.memory_type, null);
  assert.equal(got.old_odd.metadata.needs_review, true);
});

test('knowledge: a price is refused with the POS tool named; a plain fact is stored, listed and edited', { skip }, async () => {
  const bad = await api('/memory/knowledge', { method: 'POST', body: { subject: 'Refill', fact: 'A round refill is PHP 45.' } });
  assert.equal(bad.status, 400);
  const badBody = await bad.json();
  assert.equal(badBody.issues[0].tool, 'product_informations');

  const res = await api('/memory/knowledge', { method: 'POST', body: { subject: 'Hours', fact: 'We deliver Monday to Saturday.', intents: ['next_delivery'] } });
  assert.equal(res.status, 201);
  const { record } = await res.json();
  assert.equal(record.fact, 'We deliver Monday to Saturday.');
  assert.match(record.id, /^kn_/);

  const list = await (await api('/memory/knowledge?intent=next_delivery')).json();
  assert.ok(list.rows.some((r) => r.id === record.id));
  // The pre-m007 knowledge row is listed too.
  assert.ok((await (await api('/memory/knowledge')).json()).rows.some((r) => r.id === 'old_kn'));

  const put = await api(`/memory/knowledge/${record.id}`, { method: 'PUT', body: { subject: 'Hours', fact: 'We deliver Monday to Sunday.' } });
  assert.equal(put.status, 200);
  assert.equal((await put.json()).record.fact, 'We deliver Monday to Sunday.');
  const off = await api(`/memory/knowledge/${record.id}`, { method: 'PATCH', body: { is_active: false } });
  assert.equal((await off.json()).record.is_active, false);
  assert.equal((await api(`/memory/knowledge/${record.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await api(`/memory/knowledge/${record.id}`)).status, 404);
});

test('cashiers read memory but cannot write it; another tenant sees none of it', { skip }, async () => {
  assert.equal((await api('/memory/phrasings', { role: 'cashier' })).status, 200);
  assert.equal((await api('/memory/phrasings', { role: 'cashier', method: 'POST', body: { intent: 'order_status', text: 'nasaan na' } })).status, 403);
  const mine = await api('/memory/examples', { method: 'POST', body: { intent: 'order_status', customer: 'Nasaan na po?', reply: 'Papunta na po.' } });
  assert.equal(mine.status, 201);
  const theirs = await (await api('/memory/examples', { tenant: OTHER })).json();
  assert.equal(theirs.rows.length, 0);
});

test('bulk import checks every record first; partial imports keep the valid ones', { skip }, async () => {
  const records = [{ intent: 'order_status', text: 'asan na order' }, { intent: 'Bad Name', text: 'x' }];
  const all = await api('/memory/phrasings/import', { method: 'POST', body: { records } });
  assert.equal(all.status, 400);
  assert.equal((await all.json()).invalid[0].index, 1);
  const part = await api('/memory/phrasings/import', { method: 'POST', body: { records, partial: true } });
  assert.equal(part.status, 201);
  assert.equal((await part.json()).created, 1);
  const exported = await (await api('/memory/phrasings/export')).json();
  assert.ok(exported.records.some((r) => r.text === 'asan na order' && !('id' in r)));
});

test('procedures: drafts are edited, activation retires the previous version, the agent reads the active one', { skip }, async () => {
  const body = {
    intent: 'order_status', goal: 'Tell the customer where the order is',
    steps: [{ instruction: 'Look up the latest order', tool: 'order_status', args_map: { contact_number: '{{slots.contact_number}}' }, requires: ['slots.contact_number'] }],
  };
  const unknownTool = await api('/memory/procedures', { method: 'POST', body: { ...body, steps: [{ ...body.steps[0], tool: 'order.status' }] } });
  assert.equal(unknownTool.status, 400);
  assert.equal((await unknownTool.json()).issues[0].path, 'steps.0.tool');
  const v1 = (await (await api('/memory/procedures', { method: 'POST', body })).json()).procedure;
  assert.equal(v1.version, 1);
  assert.equal(v1.status, 'draft');
  assert.equal(v1.steps[0].tool, 'order_status');
  assert.equal((await api(`/memory/procedures/${v1.id}/activate`, { role: 'trainer', method: 'POST' })).status, 403);
  assert.equal((await api(`/memory/procedures/${v1.id}/activate`, { method: 'POST' })).status, 200);
  assert.equal((await api(`/memory/procedures/${v1.id}`, { method: 'PUT', body })).status, 409);

  const v2 = (await (await api('/memory/procedures', { method: 'POST', body: { ...body, goal: 'Say where the order is and when it arrives' } })).json()).procedure;
  assert.equal(v2.version, 2);
  await api(`/memory/procedures/${v2.id}/activate`, { method: 'POST' });
  const active = await db.withTenant(T, () => store.activeProcedure('order_status'));
  assert.equal(active.id, v2.id);
  assert.equal((await (await api(`/memory/procedures/${v1.id}`)).json()).procedure.status, 'retired');
  assert.equal((await api(`/memory/procedures/${v2.id}`, { method: 'DELETE' })).status, 409);
  assert.equal((await api(`/memory/procedures/${v1.id}`, { method: 'DELETE' })).status, 200);
  assert.equal(await db.withTenant(OTHER, () => store.activeProcedure('order_status')), null);

  const summary = await (await api('/memory/summary')).json();
  assert.equal(summary.procedures.active, 1);
});
