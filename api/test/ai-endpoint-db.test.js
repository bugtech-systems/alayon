// A store's AI server URL against Postgres: only owners and managers set or test it,
// and the model calls made for that store go to it (a fake Ollama here), while other
// stores keep the server default. Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_ai_url_a';
const OTHER = 'tnt_ai_url_b';

let admin; let db; let server; let base; let signJwt; let fake; let fakeUrl; let ollama;
const hits = [];

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  process.env.JWT_SECRET ||= 'ai-url-test-secret-'.padEnd(48, 'u');
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:9';
  fake = http.createServer((req, res) => {
    hits.push(req.url);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'fake-model:1b' }] }));
    if (req.url === '/api/generate') return res.end(JSON.stringify({ response: '{"ok":true}' }));
    res.statusCode = 404; res.end('{}');
  }).listen(0);
  await new Promise((r) => fake.once('listening', r));
  fakeUrl = `http://127.0.0.1:${fake.address().port}`;
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  for (const t of [T, OTHER]) {
    await admin.query(`INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1,$1,0,0) ON CONFLICT DO NOTHING`, [t]);
    await admin.query(`INSERT INTO ai_settings (id, tenant_id, created_at, updated_at) VALUES ($1,$2,0,0) ON CONFLICT DO NOTHING`, [`set_${t}`, t]);
  }
  db = await import('../src/db.js');
  ollama = await import('../src/ollama.js');
  ({ signJwt } = await import('../src/auth/tokens.js'));
  const { createApp } = await import('../src/app.js');
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  server?.close(); fake?.close();
  for (const t of [T, OTHER]) {
    await admin.query(`DELETE FROM ai_settings WHERE tenant_id = $1`, [t]).catch(() => {});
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

test('only owners and managers read, set or test the AI server URL', { skip }, async () => {
  for (const role of ['trainer', 'cashier']) {
    assert.equal((await api('/settings/ai-endpoint', { role })).status, 403);
    assert.equal((await api('/settings/ai-endpoint', { role, method: 'PUT', body: { url: fakeUrl } })).status, 403);
    assert.equal((await api('/settings/ai-endpoint/test', { role, method: 'POST', body: { url: fakeUrl } })).status, 403);
  }
  const r = await (await api('/settings/ai-endpoint')).json();
  assert.equal(r.source, 'server');
  assert.equal(r.effective_url, 'http://127.0.0.1:9');
});

test('a bad URL is refused; a good one is tested, saved and used for this store only', { skip }, async () => {
  const bad = await api('/settings/ai-endpoint', { method: 'PUT', body: { url: 'http://169.254.169.254/latest' } });
  assert.equal(bad.status, 400);
  const probe = await (await api('/settings/ai-endpoint/test', { method: 'POST', body: { url: fakeUrl } })).json();
  assert.equal(probe.ok, true);
  assert.deepEqual(probe.models.map((m) => m.name), ['fake-model:1b']);

  const saved = await (await api('/settings/ai-endpoint', { method: 'PUT', body: { url: `${fakeUrl}/` } })).json();
  assert.equal(saved.url, fakeUrl);
  assert.equal(saved.source, 'store');
  assert.equal(saved.effective_url, fakeUrl);

  hits.length = 0;
  const out = await db.withTenant(T, () => ollama.generate({ model: 'fake-model:1b', system: 's', prompt: 'p' }));
  assert.equal(out.text, '{"ok":true}');
  assert.deepEqual(hits, ['/api/generate']);
  await assert.rejects(db.withTenant(OTHER, () => ollama.generate({ model: 'x', system: 's', prompt: 'p' })), 'the other store still uses the default');

  const cleared = await (await api('/settings/ai-endpoint', { method: 'PUT', body: { url: null } })).json();
  assert.equal(cleared.source, 'server');
  assert.equal(cleared.effective_url, 'http://127.0.0.1:9');
});
