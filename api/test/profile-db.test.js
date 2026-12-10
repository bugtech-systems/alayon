// Agent profile and model roles over HTTP (Studio v2 §8, §9), against Postgres with a fake
// AI server. Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL (api-test).
import test, { before, after } from 'node:test';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_profile_a';
const TAG = 'profile-fixture-tools:1b';
const TAG_PLAIN = 'profile-fixture-plain:1b';

let admin; let db; let server; let modelServer; let base; let signJwt;
const generated = [];

before(async () => {
  if (skip) return;
  modelServer = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const json = body ? JSON.parse(body) : {};
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: TAG, size: 1e9 }, { name: TAG_PLAIN, size: 2e9 }, { name: 'nomic-embed-text:latest', size: 3e8 }] }));
    if (req.url === '/api/show') return res.end(JSON.stringify(json.model === TAG ? { capabilities: ['completion', 'tools'] } : { capabilities: ['completion'] }));
    if (req.url === '/api/generate') {
      generated.push(json);
      return res.end(JSON.stringify({ response: 'Magandang araw po!' }));
    }
    if (req.url === '/api/embeddings') return res.end(JSON.stringify({ embedding: [0.1, 0.2, 0.3] }));
    res.end('{}');
  }).listen(0, '127.0.0.1');
  await new Promise((r) => modelServer.once('listening', r));
  process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${modelServer.address().port}`;
  process.env.DATABASE_URL = APP;
  process.env.JWT_SECRET ||= 'profile-test-secret-'.padEnd(48, 'p');

  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1,$1,0,0) ON CONFLICT DO NOTHING`, [T]);
  await admin.query(`INSERT INTO ai_settings (id, tenant_id, temperature, max_response_length, confidence_threshold, response_style, created_at, updated_at)
                     VALUES ($1,$2,0.65,260,0.5,'Always say salamat.',0,0) ON CONFLICT DO NOTHING`, [`set_${T}`, T]);
  // A stored reply with its compose prompt, as a Playground turn leaves it.
  const trace = { system: 'You are "Alayon", the friendly assistant.\n\n# RESPONSE STYLE\nAlways say salamat.\n\n# FINAL GROUNDING CONTRACT\nUse only facts.', user_payload: '# CUSTOMER MESSAGE\nHello po', model: TAG_PLAIN };
  await admin.query(`INSERT INTO ai_messages (id, tenant_id, direction, message, meta, created_at, updated_at)
                     VALUES ('msg_prof_in', $1, 'in', 'Hello po', '{}'::jsonb, 1, 1),
                            ('msg_prof_out', $1, 'out', 'Hello! Salamat po.', $2::jsonb, 2, 2)`,
  [T, JSON.stringify({ analysis: { compose: { trace } }, loop: { timings: { classify: 400, compose: 1200, retrieve: 80 } } })]);
  await admin.query(`UPDATE ai_messages SET parent_id = 'msg_prof_in' WHERE id = 'msg_prof_out'`);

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
  modelServer?.close();
  for (const table of ['ai_messages', 'ai_settings']) await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [T]).catch(() => {});
  await admin.query(`DELETE FROM tenants WHERE id = $1`, [T]);
  await admin.query(`DELETE FROM ai_models WHERE name IN ($1, $2)`, [TAG, TAG_PLAIN]);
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

test('a store without a profile gets one read off its settings', { skip }, async () => {
  const s = await (await api('/settings')).json();
  assert.equal(s.profile_inferred, true);
  assert.deepEqual([s.profile.creativity, s.profile.length, s.profile.understanding], ['expressive', 'short', 'strict']);
  assert.equal(s.profile.notes, 'Always say salamat.');
});

test('saving a profile writes the settings it drives', { skip }, async () => {
  assert.equal((await api('/settings', { role: 'trainer', method: 'PATCH', body: { profile: { tone: 'formal' } } })).status, 403);
  const res = await api('/settings', { method: 'PATCH', body: { profile: { name: 'Kusina', role: 'the order assistant', tone: 'formal', length: 'detailed', creativity: 'precise', understanding: 'exploratory', when_unsure: 'ask', language: 'english' } } });
  assert.equal(res.status, 200);
  const s = await res.json();
  assert.equal(s.profile_inferred, false);
  assert.equal(s.profile.name, 'Kusina');
  assert.equal(Number(s.temperature), 0);
  assert.equal(Number(s.max_response_length), 900);
  assert.equal(Number(s.confidence_threshold), 0.25);
  assert.equal(Number(s.ambiguity_gap), 0.02);
  assert.match(s.response_style, /^Polite and formal.*Reply in English\./);
});

test('preview rewrites the latest stored reply with an unsaved profile and saves nothing', { skip }, async () => {
  const before = (await (await api('/settings')).json()).profile;
  const res = await api('/settings/preview', { method: 'POST', body: { profile: { name: 'Bida', role: 'the cashier', tone: 'warm', length: 'short', creativity: 'expressive' } } });
  assert.equal(res.status, 200);
  const p = await res.json();
  assert.equal(p.message_id, 'msg_prof_out');
  assert.equal(p.customer_text, 'Hello po');
  assert.equal(p.original, 'Hello! Salamat po.');
  assert.equal(p.preview, 'Magandang araw po!');
  const call = generated.at(-1);
  assert.equal(call.model, TAG_PLAIN);
  assert.equal(call.options?.temperature ?? call.temperature, 0.7);
  assert.match(call.system, /^You are "Bida", the cashier\./);
  assert.match(call.system, /# RESPONSE STYLE\nWarm and friendly/);
  assert.doesNotMatch(call.system, /Always say salamat/);
  assert.deepEqual((await (await api('/settings')).json()).profile, before, 'nothing saved');
});

test('model roles list the pickers, options with tool calling, and median latency', { skip }, async () => {
  const r = await (await api('/models/roles', { role: 'trainer' })).json();
  assert.deepEqual(r.roles.map((x) => x.key), ['classify', 'extract', 'agent', 'compose', 'embed']);
  const by = Object.fromEntries(r.roles.map((x) => [x.key, x]));
  assert.equal(by.classify.median_ms, 400);
  assert.equal(by.compose.median_ms, 1200);
  assert.equal(by.agent.needs_tools, true);
  assert.equal(by.embed.owner_only, true);
  assert.ok('effective' in by.classify);
  assert.equal(by.embed.effective, by.embed.value, 'a set role runs on its own model');
  const opt = Object.fromEntries(r.options.chat.map((o) => [o.name, o]));
  assert.equal(opt[TAG].tool_calling, true);
  assert.equal(opt[TAG_PLAIN].tool_calling, false);
  assert.equal(opt[TAG].registered, false);
  assert.deepEqual(r.options.embed.map((o) => o.name), ['nomic-embed-text:latest']);
});

test('picking an installed model registers it and sets the role; others are refused', { skip }, async () => {
  assert.equal((await api('/models/roles/agent', { role: 'trainer', method: 'PUT', body: { model: TAG } })).status, 403);
  assert.equal((await api('/models/roles/agent', { method: 'PUT', body: { model: 'not-installed:7b' } })).status, 400);
  assert.equal((await api('/models/roles/nope', { method: 'PUT', body: { model: TAG } })).status, 404);
  assert.equal((await api('/models/roles/agent', { method: 'PUT', body: { model: TAG } })).status, 200);
  const row = await admin.query(`SELECT model_name, is_active FROM ai_models WHERE name = $1`, [TAG]);
  assert.deepEqual(row.rows[0], { model_name: TAG, is_active: true });
  const s = await (await api('/settings')).json();
  assert.equal(s.agent_model, TAG);
  const r = await (await api('/models/roles')).json();
  assert.equal(r.roles.find((x) => x.key === 'agent').value, TAG);
  assert.equal(r.options.chat.find((o) => o.name === TAG).registered, true);
  // Clearing goes back to "Same as Compose".
  assert.equal((await api('/models/roles/agent', { method: 'PUT', body: { model: null } })).status, 200);
  assert.equal((await (await api('/settings')).json()).agent_model, null);
  // Embeddings: owners only, never empty.
  assert.equal((await api('/models/roles/embed', { role: 'manager', method: 'PUT', body: { model: 'nomic-embed-text:latest' } })).status, 403);
  assert.equal((await api('/models/roles/embed', { method: 'PUT', body: { model: null } })).status, 400);
});

test("the store's pick for a role beats an intent's own model, which applies only when none is picked", { skip }, async () => {
  const { resolveModels } = await import('../src/langchain/models.js');
  const { normalizeRuntimeSettings } = await import('../src/langchain/runtimeSettings.js');
  const t = Date.now();
  await admin.query(`INSERT INTO ai_models (id, name, model_name, is_active, created_at, updated_at) VALUES ($1,$1,$1,TRUE,$2,$2) ON CONFLICT DO NOTHING`, ['profile-fixture-intent-model', t]);
  const intent = { name: 'x', model_name: 'profile-fixture-intent-model', metadata: {} };
  try {
    const picked = await db.withTenant(T, () => resolveModels({ intent, settings: normalizeRuntimeSettings({ metadata: { compose_model: TAG, classify_model: TAG } }) }));
    assert.equal(picked.compose.name, TAG);
    assert.equal(picked.classify.name, TAG);
    const none = await db.withTenant(T, () => resolveModels({ intent, settings: normalizeRuntimeSettings({}) }));
    assert.equal(none.compose.name, 'profile-fixture-intent-model');
  } finally {
    await admin.query(`DELETE FROM ai_models WHERE name = 'profile-fixture-intent-model'`);
  }
});

test('testing a role times one short prompt to its model', { skip }, async () => {
  await api('/models/roles/compose', { method: 'PUT', body: { model: TAG_PLAIN } });
  const t = await (await api('/models/roles/compose/test', { method: 'POST', body: {} })).json();
  assert.equal(t.ok, true);
  assert.equal(t.model, TAG_PLAIN);
  assert.equal(t.reply, 'Magandang araw po!');
  assert.ok(Number.isFinite(t.ms));
  const e = await (await api('/models/roles/embed/test', { method: 'POST', body: { model: 'nomic-embed-text:latest' } })).json();
  assert.equal(e.reply, '3 dimensions');
});
