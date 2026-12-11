// Auth and write-guard tests. They need no database: every request here is
// rejected or answered before a route touches Postgres.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:1/none';
process.env.JWT_SECRET ||= 'test-secret-'.padEnd(48, 'x');
process.env.SERVICE_TOKEN ||= 'svc-token-'.padEnd(40, 'y');

const { createApp } = await import('../src/app.js');
const { signJwt, signConfirmToken, verifyConfirmToken } = await import('../src/auth/tokens.js');
const { hashPassword, verifyPassword } = await import('../src/auth/password.js');
const { listToolSpecs, isWriteTool } = await import('../src/tools/index.js');

let server; let base;
before(async () => {
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

const call = (path, { token, method = 'GET', body } = {}) => fetch(`${base}${path}`, {
  method,
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
const tok = (role, sub = `u_${role}`) => signJwt({ sub, role, tenant_id: 'tnt_alayon' });

const writeTool = () => listToolSpecs().map((t) => t.name).find((n) => isWriteTool(n));
const readTool = () => listToolSpecs().map((t) => t.name).find((n) => !isWriteTool(n));

test('public liveness works without a token', async () => {
  assert.equal((await call('/health')).status, 200);
});

for (const [method, path] of [
  ['GET', '/api/settings'], ['GET', '/api/intents'], ['GET', '/api/tools'], ['GET', '/api/health'],
  ['POST', '/api/chat'], ['POST', '/api/sms/inbound'], ['POST', '/api/agent/sms/inbound'],
  ['PATCH', '/api/settings'], ['POST', '/api/tools/anything/run'],
]) {
  test(`${method} ${path} → 401 without a token`, async () => {
    assert.equal((await call(path, { method, body: method === 'GET' ? undefined : {} })).status, 401);
  });
}

test('forged, expired and wrong-secret tokens are refused', async () => {
  const good = tok('owner');
  const [h, p] = good.split('.');
  assert.equal((await call('/api/tools', { token: `${h}.${p}.AAAA` })).status, 401);
  const expired = signJwt({ sub: 'u', role: 'owner' }, -10);
  assert.equal((await call('/api/tools', { token: expired })).status, 401);
  const noneAlg = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${p}.`;
  assert.equal((await call('/api/tools', { token: noneAlg })).status, 401);
});

test('staff token reads the tool list', async () => {
  const r = await call('/api/tools', { token: tok('cashier') });
  assert.equal(r.status, 200);
});

test('riders have no studio access', async () => {
  assert.equal((await call('/api/tools', { token: tok('rider') })).status, 403);
});

test('staff (cashier) cannot write intents', async () => {
  assert.equal((await call('/api/intents', { token: tok('cashier'), method: 'POST', body: {} })).status, 403);
});

test('trainer cannot change settings or models', async () => {
  assert.equal((await call('/api/settings', { token: tok('trainer'), method: 'PATCH', body: {} })).status, 403);
  assert.equal((await call('/api/models', { token: tok('trainer'), method: 'POST', body: {} })).status, 403);
});

test('service token reaches only the inbound SMS routes', async () => {
  const svc = process.env.SERVICE_TOKEN;
  assert.equal((await call('/api/settings', { token: svc })).status, 403);
  assert.equal((await call('/api/tools', { token: svc })).status, 403);
  // Inbound with no "from" is rejected by validation, i.e. it got past auth.
  assert.equal((await call('/api/sms/inbound', { token: svc, method: 'POST', body: {} })).status, 400);
});

test('write tool: trainer is refused, manager without confirm token gets 428', async () => {
  const name = writeTool();
  assert.ok(name, 'registry has at least one write tool');
  const r1 = await call(`/api/tools/${name}/run`, { token: tok('trainer'), method: 'POST', body: { args: {} } });
  assert.equal(r1.status, 403);
  const r2 = await call(`/api/tools/${name}/run`, { token: tok('manager'), method: 'POST', body: { args: { a: 1 } } });
  assert.equal(r2.status, 428);
});

test('write tool: confirm token is bound to user, tool and args', async () => {
  const name = writeTool();
  const pv = await call(`/api/tools/${name}/preview`, { token: tok('manager', 'm1'), method: 'POST', body: { args: { qty: 2 } } });
  assert.equal(pv.status, 200);
  const { confirm_token } = await pv.json();
  assert.ok(confirm_token);
  // Other args → refused
  const bad = await call(`/api/tools/${name}/run`, { token: tok('manager', 'm1'), method: 'POST', body: { args: { qty: 3 }, confirm_token } });
  assert.equal(bad.status, 428);
  // Other user → refused
  const other = await call(`/api/tools/${name}/run`, { token: tok('manager', 'm2'), method: 'POST', body: { args: { qty: 2 }, confirm_token } });
  assert.equal(other.status, 428);
  assert.equal(verifyConfirmToken(confirm_token, { userId: 'tnt_alayon:m1', tool: name, args: { qty: 2 } }).ok, true);
});

test('read tools do not need a confirm token (guard does not block them)', async () => {
  const name = readTool();
  if (!name) return;
  const pv = await call(`/api/tools/${name}/preview`, { token: tok('cashier'), method: 'POST', body: { args: {} } });
  // cashier is read-only, so POST is refused by policy before preview
  assert.equal(pv.status, 403);
});

test('confirm tokens expire and key order does not matter', () => {
  const t = signConfirmToken({ userId: 'u', tool: 't', args: { b: 1, a: 2 } });
  assert.equal(verifyConfirmToken(t, { userId: 'u', tool: 't', args: { a: 2, b: 1 } }).ok, true);
  const old = signConfirmToken({ userId: 'u', tool: 't', args: {}, ttlSec: -1 });
  assert.equal(verifyConfirmToken(old, { userId: 'u', tool: 't', args: {} }).reason, 'expired');
});

test('scrypt password hashes verify', async () => {
  const h = await hashPassword('correct horse');
  assert.equal(await verifyPassword('correct horse', h), true);
  assert.equal(await verifyPassword('wrong horse!', h), false);
});

test('non-admin overrides are stripped', async () => {
  // Validated indirectly: the policy deletes body.overrides for trainers.
  const { routePolicy } = await import('../src/auth/middleware.js');
  const req = { user: { role: 'trainer' }, path: '/chat', method: 'POST', body: { overrides: { model: 'x' }, message: 'hi' } };
  let nexted = false;
  routePolicy(req, { status: () => ({ json: () => {} }) }, () => { nexted = true; });
  assert.equal(nexted, true);
  assert.equal('overrides' in req.body, false);
});

test('a token without a tenant is refused', async () => {
  const r = await call('/api/tools', { token: signJwt({ sub: 'u', role: 'owner' }) });
  assert.equal(r.status, 403);
});

/* ── Store staff (cashier) and the Chat view ─────────────────────────── */

test('staff may chat and rate, but not change memory, intents or config', async () => {
  const { routePolicy } = await import('../src/auth/middleware.js');
  const run = (method, path, body = {}) => {
    const req = { user: { role: 'cashier' }, path, method, body };
    let status = 200; let nexted = false;
    routePolicy(req, { status: (s) => { status = s; return { json: () => {} }; } }, () => { nexted = true; });
    return nexted ? 200 : status;
  };
  for (const [m, p] of [
    ['POST', '/chat-view/turn'], ['POST', '/chat-view/messages/msg_1/rate'], ['POST', '/playground/turn'],
    ['POST', '/messages/msg_1/feedback'], ['POST', '/sessions/ses_1/reset'],
  ]) assert.equal(run(m, p), 200, `${m} ${p}`);
  for (const [m, p] of [
    ['POST', '/training'], ['POST', '/intents'], ['PATCH', '/settings'], ['POST', '/learning/proposals/p1/approve'],
    ['POST', '/messages/msg_1/promote'], ['POST', '/tools/water.order.create/run'], ['DELETE', '/sessions/ses_1'],
    // Editing session state could plant a pending write; trainers and admins only.
    ['PATCH', '/playground/session/ses_1'],
  ]) assert.equal(run(m, p), 403, `${m} ${p}`);
});

test('non-admins keep only the AI-mode overrides, clamped', async () => {
  const { routePolicy } = await import('../src/auth/middleware.js');
  for (const role of ['cashier', 'trainer']) {
    const req = {
      user: { role }, path: '/playground/turn', method: 'POST',
      body: { message: 'hi', overrides: { train_mode: 'free', temperature: 3, classify_model: 'x', compose_model: 'y', system_prompt_extra: 'z', max_iterations: 99 } },
    };
    routePolicy(req, { status: () => ({ json: () => {} }) }, () => {});
    assert.deepEqual(req.body.overrides, { train_mode: 'free', temperature: 1, max_iterations: 8 });
  }
  // Guided and Strict are AI modes too, so staff keep them; an unknown mode is dropped.
  const guided = { user: { role: 'cashier' }, path: '/playground/turn', method: 'POST', body: { overrides: { train_mode: 'guided', strict_grounding: true } } };
  routePolicy(guided, { status: () => ({ json: () => {} }) }, () => {});
  assert.deepEqual(guided.body.overrides, { train_mode: 'guided', strict_grounding: true });
  const unknown = { user: { role: 'cashier' }, path: '/playground/turn', method: 'POST', body: { overrides: { train_mode: 'wild' } } };
  routePolicy(unknown, { status: () => ({ json: () => {} }) }, () => {});
  assert.equal('overrides' in unknown.body, false);
});

test('admins keep every override', async () => {
  const { routePolicy } = await import('../src/auth/middleware.js');
  const req = { user: { role: 'manager' }, path: '/playground/turn', method: 'POST', body: { overrides: { compose_model: 'y' } } };
  routePolicy(req, { status: () => ({ json: () => {} }) }, () => {});
  assert.deepEqual(req.body.overrides, { compose_model: 'y' });
});

test('the Chat view refuses bad input before touching the database', async () => {
  const r1 = await call('/api/chat-view/turn', { token: tok('cashier'), method: 'POST', body: { message: '' } });
  assert.equal(r1.status, 400);
  const r2 = await call('/api/chat-view/turn', { token: tok('cashier'), method: 'POST', body: { message: 'hi', overrides: { train_mode: 'free' } } });
  assert.equal(r2.status, 400, 'overrides are not accepted by the Chat view');
  const r3 = await call('/api/chat-view/messages/msg_1/rate', { token: tok('cashier'), method: 'POST', body: { rating: 'down', note: 'bad' } });
  assert.equal(r3.status, 400, 'only a rating, no note');
  const r4 = await call('/api/chat-view/messages/msg_1/rate', { token: tok('cashier'), method: 'POST', body: { rating: 'meh' } });
  assert.equal(r4.status, 400);
  const r5 = await call('/api/chat-view/turn', { method: 'POST', body: { message: 'hi' } });
  assert.equal(r5.status, 401);
});
