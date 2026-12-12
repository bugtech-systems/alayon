// Each POS store's own agent account (src/pos/agentAccounts.js).
// A fake POS stands in for alayon-pos: users open only stores of their own business, like the real
// one. The shared POS_EMAIL account belongs to the water store; the owner of another business signs
// in to the Studio, which gives that business's stores an agent account. Tools then work there.
// Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL (api-test).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;

const WATER = '11111111-1111-4111-8111-111111111111';
const BELLY_A = '22222222-2222-4222-8222-222222222222';
const BELLY_B = '33333333-3333-4333-8333-333333333333';
const T_BELLY = 'tnt_belly_a';

process.env.POS_API_URL = 'http://pos.test/api/v1';
process.env.POS_EMAIL = 'shared@water.test';
process.env.POS_PASSWORD = 'shared-pass';
process.env.POS_STORE_ID = WATER;
process.env.POS_API_URL_NO_REWRITE = '1';

/* ── Fake POS ────────────────────────────────────────────────── */
const stores = {
  [WATER]: { id: WATER, slug: 'water', name: 'Water', businessType: 'WATER_REFILLING', business: 'w' },
  [BELLY_A]: { id: BELLY_A, slug: 'belly-a', name: 'Belly A', businessType: 'RESTAURANT', business: 'b' },
  [BELLY_B]: { id: BELLY_B, slug: 'belly-b', name: 'Belly B', businessType: 'RESTAURANT', business: 'b' },
};
const users = {
  'shared@water.test': { id: 'u-shared', password: 'shared-pass', role: 'OWNER', stores: [WATER] },
  'owner@belly.test': { id: 'u-belly', password: 'belly-pass', role: 'OWNER', stores: [BELLY_A, BELLY_B] },
};
const tokens = new Map(); // token -> { email, storeId }
const calls = [];
let seq = 0;

function issue(email, storeId) {
  const token = `tok${++seq}`;
  tokens.set(token, { email, storeId });
  return token;
}
const ok = (data, status = 200) => new Response(JSON.stringify({ data }), { status, headers: { 'content-type': 'application/json' } });
const err = (status, code, message) => new Response(JSON.stringify({ error: { code, message } }), { status });

async function fakePos(url, init = {}) {
  const u = new URL(url);
  const path = u.pathname.replace('/api/v1', '');
  const method = init.method || 'GET';
  const body = init.body ? JSON.parse(init.body) : null;
  const auth = tokens.get(String(init.headers?.authorization || '').replace('Bearer ', ''));
  calls.push(`${method} ${path}`);

  if (path === '/auth/login') {
    const user = users[body.email];
    if (!user || user.password !== body.password) return err(401, 'UNAUTHORIZED', 'Email or password is incorrect');
    // Like the POS: the asked-for store when allowed, else the user's own store.
    const storeId = user.stores.includes(body.storeId) ? body.storeId : user.stores[0];
    const access = issue(body.email, storeId);
    return ok({
      user: { id: user.id, email: body.email, name: body.email, role: user.role },
      merchant: stores[storeId],
      stores: user.stores.map((id) => ({ ...stores[id], type: stores[id].businessType, role: user.role, isActive: true })),
      permissions: ['dashboard.view'],
      tokens: { accessToken: access, refreshToken: `r-${access}-xxxxxxxxxxxxxxxxxxxx`, accessTokenExpiresAt: new Date(Date.now() + 600_000).toISOString() },
    });
  }
  if (path === '/auth/logout') return ok({ success: true });
  if (!auth) return err(401, 'UNAUTHORIZED', 'no token');
  if (path === '/auth/switch-store') {
    if (!users[auth.email].stores.includes(body.storeId)) return err(403, 'FORBIDDEN', 'not your store');
    return ok({ merchant: stores[body.storeId], accessToken: issue(auth.email, body.storeId) });
  }
  if (path === '/users' && method === 'GET') {
    return ok(Object.entries(users).filter(([, x]) => x.stores.includes(auth.storeId)).map(([email, x]) => ({ id: x.id, email, role: x.role })));
  }
  if (path === '/users' && method === 'POST') {
    if (users[body.email]) return err(409, 'CONFLICT', 'A user with that email already exists');
    users[body.email] = { id: `u-${seq++}`, password: body.password, role: body.role, stores: [auth.storeId] };
    return ok({ user: { id: users[body.email].id, email: body.email }, temporaryPassword: null, generatedPin: null }, 201);
  }
  if (path.startsWith('/users/') && method === 'PATCH') {
    const entry = Object.entries(users).find(([, x]) => x.id === path.split('/')[2]);
    entry[1].password = body.password;
    return ok({ id: entry[1].id });
  }
  if (path === '/dashboard/summary') return ok({ salesCents: auth.storeId === BELLY_A ? 123400 : 500, store: stores[auth.storeId].slug });
  return err(404, 'NOT_FOUND', path);
}

let admin; let client; let accounts; let db;

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  globalThis.fetch = fakePos;
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`DELETE FROM pos_agent_accounts WHERE store_id = ANY($1)`, [[WATER, BELLY_A, BELLY_B]]);
  client = await import('../src/pos/client.js');
  accounts = await import('../src/pos/agentAccounts.js');
  db = await import('../src/db.js');
  client.resetPosClient();
  client.setTenantStore(T_BELLY, BELLY_A, 'RESTAURANT');
});

after(async () => {
  if (skip) return;
  await admin.query(`DELETE FROM pos_agent_accounts WHERE store_id = ANY($1)`, [[WATER, BELLY_A, BELLY_B]]);
  await admin.end();
  await db.pool.end();
});

test('sealed secrets open again, and a tampered one does not', { skip }, () => {
  const s = accounts.seal('p@ss-word');
  assert.notEqual(s, 'p@ss-word');
  assert.equal(accounts.open(s), 'p@ss-word');
  assert.equal(accounts.open(s.slice(0, -2) + 'AA'), null);
});

test('without its own account another business\'s store says how to connect it', { skip }, async () => {
  const r = await db.withTenant(T_BELLY, () => client.posGet('/dashboard/summary').catch((e) => e));
  assert.equal(r.code, 'POS_STORE_MISMATCH');
  assert.match(r.message, /signs in to the Studio once/);
  assert.equal(client.agentAccountKind(BELLY_A), 'shared');
});

test('an owner\'s sign-in gives each of their stores an agent account, and tools then work there', { skip }, async () => {
  const session = await client.posUserLogin({ email: 'owner@belly.test', password: 'belly-pass', storeId: BELLY_A, keepSession: true });
  assert.ok(session.tokens?.accessToken, 'the session is kept for the setup');
  const { opened, all } = accounts.connectAgentAccounts(session, {
    actor: 'pos_u-belly', first: BELLY_A,
    tenantFor: (id) => (id === BELLY_A ? T_BELLY : null),
    hasAccount: (id) => client.agentAccountKind(id) === 'store',
  });
  assert.deepEqual(await opened, { store_id: BELLY_A, ok: true, created: true });
  const results = await all;
  assert.equal(results.length, 2);
  assert.ok(results.every((r) => r.ok));
  assert.ok(calls.includes('POST /auth/switch-store'), 'the second store is opened with the same sign-in');
  assert.ok(calls.filter((c) => c === 'POST /auth/logout').length >= 1, 'the owner session is signed out');

  const rows = (await admin.query(`SELECT store_id, tenant_id, email, secret FROM pos_agent_accounts WHERE store_id = ANY($1) ORDER BY store_id`, [[BELLY_A, BELLY_B]])).rows;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].tenant_id, T_BELLY);
  assert.equal(rows[0].email, accounts.agentEmailFor(BELLY_A));
  assert.ok(!rows[0].secret.includes(users[rows[0].email].password), 'the password is stored sealed');
  assert.equal(users[accounts.agentEmailFor(BELLY_A)].role, 'ADMIN');

  const summary = await db.withTenant(T_BELLY, () => client.posGet('/dashboard/summary'));
  assert.deepEqual(summary, { salesCents: 123400, store: 'belly-a' });
  assert.equal(client.agentAccountKind(BELLY_A), 'store');
});

test('a second sign-in leaves working accounts alone; a lost one is reset, not duplicated', { skip }, async () => {
  const before = calls.length;
  let session = await client.posUserLogin({ email: 'owner@belly.test', password: 'belly-pass', keepSession: true });
  let run = accounts.connectAgentAccounts(session, { hasAccount: (id) => client.agentAccountKind(id) === 'store' });
  assert.deepEqual(await run.all, []);
  assert.ok(!calls.slice(before).some((c) => c.startsWith('POST /users')), 'no staff created again');

  // The key changed (or the row was lost): the account is set up again by resetting its password.
  client.setStoreCredentials(BELLY_B, null);
  session = await client.posUserLogin({ email: 'owner@belly.test', password: 'belly-pass', keepSession: true });
  run = accounts.connectAgentAccounts(session, { hasAccount: (id) => client.agentAccountKind(id) === 'store' });
  const res = await run.all;
  assert.deepEqual(res.map((r) => [r.store_id, r.ok, r.created]), [[BELLY_B, true, false]]);
  assert.ok(calls.some((c) => c.startsWith('PATCH /users/')));
});

test('accounts load from the database on startup', { skip }, async () => {
  client.resetPosClient();
  client.setTenantStore(T_BELLY, BELLY_A, 'RESTAURANT');
  assert.equal(await accounts.loadAgentAccounts(), 2);
  assert.equal(await accounts.loadAgentAccounts(), 0, 'nothing changed on the next refresh');
  const summary = await db.withTenant(T_BELLY, () => client.posGet('/dashboard/summary'));
  assert.equal(summary.store, 'belly-a');
});

test('the shared store keeps the shared account', { skip }, async () => {
  const session = await client.posUserLogin({ email: 'shared@water.test', password: 'shared-pass', keepSession: true });
  const { all } = accounts.connectAgentAccounts(session, { hasAccount: () => false });
  assert.deepEqual(await all, []);
  assert.equal(client.agentAccountKind(WATER), 'shared');
});
