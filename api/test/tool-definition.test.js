// One tool definition (tools/definition.js): checking, templates, steps over a fake POS, the
// reply mapping, legacy owner tools, bundles, and the default tools that moved from code to steps.
// No database or POS server needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import {
  normalizeDefinition, runDefinition, fill, toolSpec, toolBundle, readBundle, zodShape, inputsFrom, ToolDefinitionError,
} from '../src/tools/definition.js';
import { DEFAULT_DEFINITIONS, defaultToolsFor } from '../src/tools/defaults.js';
import { pesos, php } from '../src/pos/data.js';

/** A POS that answers from a table of paths, and records what was asked. */
function fakePos(routes) {
  const calls = [];
  return {
    calls,
    connections: {
      pos: {
        request: async (method, path, body) => {
          calls.push({ method, path, body });
          const key = `${method} ${path.split('?')[0]}`;
          if (!(key in routes)) throw new Error(`unexpected ${key}`);
          return typeof routes[key] === 'function' ? routes[key](path, body) : routes[key];
        },
      },
    },
  };
}
const def = (name) => DEFAULT_DEFINITIONS.find((d) => d.name === name);

/* ── The three default tools that are now steps, against the code they replaced ── */

// The handlers as they were before (tools/defaults.js at commit e055b70), on an injected POS.
const truthy = (v) => v === true || ['true', 'yes', 'oo', '1'].includes(String(v ?? '').toLowerCase());
const manilaIso = (d, end = false) => {
  if (!d) return null;
  const t = Date.parse(/T/.test(d) ? d : `${d}T${end ? '23:59:59.999' : '00:00:00.000'}+08:00`);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const legacy = {
  async staff_lists(posGet, args = {}) {
    let staff = ((await posGet('/users')) || []).filter((u) => !u.deletedAt).map((u) => ({
      staff_id: u.id, name: u.name, role: u.roleTitle || u.role, active: !!u.active, on_duty: u.shiftStatus === 'CLOCKED_IN', clocked_in_at: u.clockedInAt || null,
    }));
    if (truthy(args.on_duty)) staff = staff.filter((s) => s.on_duty);
    if (args.role) staff = staff.filter((s) => String(s.role).toLowerCase().includes(String(args.role).toLowerCase()));
    return {
      ok: true,
      message: staff.length ? staff.slice(0, 10).map((s) => `${s.name} (${String(s.role).toLowerCase()}${s.on_duty ? ', on duty' : ''})`).join('; ') : 'No matching staff.',
      data: { total: staff.length, staff: staff.slice(0, 50) },
    };
  },
  async laundry_price_list(posGet, args = {}) {
    const rows = ((await posGet('/laundry/price-list')) || [])
      .filter((r) => !args.service || r.service === String(args.service).toUpperCase().replace(/\s+/g, '_'))
      .filter((r) => !args.item || r.item.toLowerCase().includes(String(args.item).toLowerCase()))
      .map((r) => ({ service: r.service, item: r.item, normal_php: pesos(r.normalCents), express_php: pesos(r.expressCents), normal_display: php(r.normalCents), product_id: r.productId }));
    return {
      ok: true,
      message: rows.length ? rows.slice(0, 8).map((r) => `${r.item} ${r.service.toLowerCase().replace('_', ' ')}: ${r.normal_display}`).join('; ') : 'No matching price.',
      data: { prices: rows.slice(0, 40), total: rows.length, currency: 'PHP' },
    };
  },
  async sales_summary(posGet, args = {}) {
    const from = manilaIso(args.from); const to = manilaIso(args.to || args.from, true);
    const qs = [from && `from=${encodeURIComponent(from)}`, to && `to=${encodeURIComponent(to)}`].filter(Boolean).join('&');
    const d = await posGet(`/dashboard/summary${qs ? `?${qs}` : ''}`);
    const k = d?.kpis || {};
    return {
      ok: true,
      message: `Sales ${php(k.salesCents)} from ${k.transactions || 0} transaction(s); average ${php(k.avgBasketCents)}.`,
      data: {
        range: d?.range || null, sales_php: pesos(k.salesCents), transactions: k.transactions || 0, avg_basket_php: pesos(k.avgBasketCents),
        items_sold: k.itemsSold || 0, refunds_php: pesos(k.refundsCents), gross_profit_php: pesos(k.grossProfitCents),
        pending_online_orders: k.pendingOnlineOrders || 0, low_stock: k.lowStockCount || 0,
        top_products: (d?.topProducts || []).slice(0, 5).map((p) => ({ name: p.name, qty: p.qty, sales_php: pesos(p.salesCents) })),
        payments: (d?.payments || []).map((p) => ({ method: p.method, amount_php: pesos(p.amountCents ?? p.salesCents) })),
      },
    };
  },
};

const USERS = [
  { id: 'u1', name: 'Ana', roleTitle: 'Cashier', role: 'STAFF', active: true, shiftStatus: 'CLOCKED_IN', clockedInAt: '2026-12-12T01:00:00Z' },
  { id: 'u2', name: 'Ben', roleTitle: '', role: 'MANAGER', active: true, shiftStatus: 'CLOCKED_OUT' },
  { id: 'u3', name: 'Cy', role: 'STAFF', active: false, deletedAt: '2026-01-01' },
  { id: 'u4', name: 'Dee', roleTitle: 'Rider', role: 'STAFF', active: 0, shiftStatus: 'CLOCKED_IN' },
];
const PRICES = [
  { service: 'WASH_FOLD', item: 'Clothes', normalCents: 3500, expressCents: 5000, productId: 'p1' },
  { service: 'DRY_CLEAN', item: 'Barong', normalCents: 25000, expressCents: 35000, productId: 'p2' },
  { service: 'WASH_FOLD', item: 'Bedsheet', normalCents: 6000, expressCents: 8000, productId: 'p3' },
];
const SUMMARY = {
  range: { from: 'a', to: 'b' },
  kpis: { salesCents: 1234500, transactions: 37, avgBasketCents: 33365, itemsSold: 90, refundsCents: 0, grossProfitCents: 400000, lowStockCount: 2 },
  topProducts: [{ name: 'Refill', qty: 50, salesCents: 150000 }, { name: 'Ice', qty: 3, salesCents: 12000 }],
  payments: [{ method: 'CASH', amountCents: 1000000 }, { method: 'GCASH', salesCents: 234500 }],
};

const CASES = [
  ['staff_lists', { '/users': USERS }, [{}, { on_duty: true }, { role: 'cash' }, { role: 'nobody' }]],
  ['laundry_price_list', { '/laundry/price-list': PRICES }, [{}, { service: 'wash fold' }, { item: 'barong' }, { service: 'iron' }]],
  ['sales_summary', { '/dashboard/summary': SUMMARY }, [{}, { from: '2026-12-01' }, { from: '2026-12-01', to: '2026-12-10' }]],
  ['sales_summary', { '/dashboard/summary': {} }, [{}]],
];

for (const [name, table, argSets] of CASES) {
  test(`${name}: the steps answer what its code answered`, async () => {
    for (const args of argSets) {
      const oldPaths = [];
      const posGet = async (path) => { oldPaths.push(path); return table[path.split('?')[0]]; };
      const expected = await legacy[name](posGet, args);
      const pos = fakePos(Object.fromEntries(Object.entries(table).map(([p, v]) => [`GET ${p}`, v])));
      const got = await runDefinition(def(name), { args, connections: pos.connections });
      assert.deepEqual(got, expected, `${name} ${JSON.stringify(args)}`);
      assert.deepEqual(pos.calls.map((c) => c.path), oldPaths, 'the same POS calls');
    }
  });
}

/* ── Every default tool ── */

test('every default tool is a definition; the code ones name a transform that exists', () => {
  assert.equal(DEFAULT_DEFINITIONS.length, 23);
  for (const d of DEFAULT_DEFINITIONS) {
    assert.equal(d.format, 'alayon.tool/1');
    assert.equal(d.kind, 'api');
    assert.equal(d.config.connection, 'pos');
    assert.ok(d.config.transform || d.config.steps.length, `${d.name} has steps or a transform`);
    if (d.effect === 'write') assert.equal(d.cache_ttl_s, 0, `${d.name} writes and is never cached`);
  }
  const spec = defaultToolsFor(null).find((t) => t.name === 'order_create');
  assert.deepEqual([spec.mutating, spec.preview, spec.saves], [true, 'order_quote', { order_id: 'reference' }]);
  assert.equal(defaultToolsFor(null).find((t) => t.name === 'customers_lists').audience, 'staff');
});

/* ── Checking ── */

const own = (over = {}) => ({
  name: 'custom.points', kind: 'api', description: 'Loyalty points.',
  inputs: { type: 'object', properties: { card: { type: 'string' } }, required: ['card'] },
  config: { connection: 'http', base_url: 'https://example.com', steps: [{ method: 'GET', path: '/points/{{args.card}}' }] },
  ...over,
});

test('a definition is checked: steps on the connection, writes declared, no unknown references', () => {
  assert.equal(normalizeDefinition(own()).effect, 'read');
  const rejects = (over, msg) => assert.throws(() => normalizeDefinition(own(over)), (e) => e instanceof ToolDefinitionError && msg.test(e.message));
  rejects({ config: { connection: 'http', base_url: 'https://example.com', steps: [{ method: 'POST', path: '/redeem' }] } }, /write tool/);
  rejects({ config: { connection: 'http', base_url: 'https://example.com', steps: [{ path: 'https://evil.test/x' }] } }, /starts with \//);
  rejects({ config: { connection: 'http', base_url: 'https://example.com', steps: [{ path: '/a/{{args.nope}}' }] } }, /not an input/);
  rejects({ config: { connection: 'http', base_url: 'https://example.com', steps: [{ path: '/a/{{steps.later.id}}' }] } }, /no earlier step/);
  rejects({ config: { connection: 'http', base_url: 'https://{{args.card}}.example.com', steps: [{ path: '/' }] } }, /host/);
  rejects({ effect: 'write', cache_ttl_s: 60 }, /never answered from an earlier result/);
  rejects({ inputs: { type: 'object', properties: { customer_phone: { type: 'string' } } } }, /filled in automatically/);
  assert.ok(normalizeDefinition({ ...own(), effect: 'write', config: { connection: 'http', base_url: 'https://example.com', steps: [{ method: 'POST', path: '/redeem' }] } }));
});

test('an owner tool saved before definitions reads as one step', () => {
  const d = normalizeDefinition({
    name: 'custom.loyalty', kind: 'api', description: 'Points',
    config: { url: 'https://example.com/points/{{customer_phone}}', method: 'POST', args: { branch: 'string' }, required: [], result_path: 'data.points' },
  });
  assert.deepEqual([d.effect, d.config.base_url, d.config.steps[0].path, d.config.steps[0].result, d.config.steps[0].send_args], ['write', 'https://example.com', '/points/{{customer_phone}}', 'data.points', true]);
  assert.deepEqual(d.inputs, inputsFrom({ branch: 'string' }, []));
});

/* ── Running ── */

test('templates: "{{x}}" alone keeps its type; alternatives and filters', () => {
  const scope = { args: { qty: 3, to: null, from: '2026-12-01', name: 'Ana Cruz' }, steps: { c: { id: 'c1' } } };
  assert.equal(fill('{{args.qty}}', scope), 3);
  assert.equal(fill('/customers/{{steps.c.id}}/x', scope), '/customers/c1/x');
  assert.equal(fill('{{args.to,args.from|manila_day_end}}', scope), '2026-12-01T15:59:59.999Z');
  assert.equal(fill('{{args.name|upper}}', scope), 'ANA CRUZ');
  assert.equal(fill('{{args.missing|default:0}}', scope), 0);
  assert.throws(() => fill('{{args.qty|shout}}', scope), /Unknown filter/);
});

test('a POS tool runs its steps in order, later steps read earlier ones, "when" skips a step', async () => {
  const d = normalizeDefinition({
    name: 'custom.statement', kind: 'api', description: 'A customer statement.',
    inputs: { type: 'object', properties: { contact_number: { type: 'string' }, detailed: { type: 'boolean' } }, required: [] },
    config: {
      connection: 'pos',
      steps: [
        { method: 'GET', path: '/customers', query: { q: '{{args.contact_number,customer_phone}}' }, as: 'found', result: '0' },
        { method: 'GET', path: '/customers/{{steps.found.id}}/statement', as: 'statement' },
        { method: 'GET', path: '/customers/{{steps.found.id}}/notes', when: '{{args.detailed}}', as: 'notes' },
      ],
      output: { from: '{{steps.statement.lines}}', fields: { what: 'label', php: { path: 'amountCents', as: 'pesos' } }, as: 'lines', message: '{{total}} line(s).' },
    },
    saves: { customer_id: 'lines.0.what' },
  });
  const pos = fakePos({
    'GET /customers': [{ id: 'c 9', name: 'Ana' }],
    'GET /customers/c%209/statement': { lines: [{ label: 'Refill', amountCents: 3000 }] },
  });
  const r = await runDefinition(d, { args: {}, ctx: { contactNumber: '09171234567' }, connections: pos.connections });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(r.data, { total: 1, lines: [{ what: 'Refill', php: 30 }] });
  assert.equal(r.message, '1 line(s).');
  assert.deepEqual(pos.calls.map((c) => c.path), ['/customers?q=09171234567', '/customers/c%209/statement'], 'the id is encoded; the notes step is skipped');
  assert.equal(toolSpec(d).saves.customer_id, 'lines.0.what');
});

test('a missing required input is asked for, not sent', async () => {
  const pos = fakePos({});
  const r = await runDefinition(normalizeDefinition({ ...own(), config: { connection: 'pos', steps: [{ method: 'GET', path: '/x/{{args.card}}' }] } }), { args: {}, connections: pos.connections });
  assert.deepEqual([r.ok, pos.calls.length], [false, 0]);
  assert.match(r.message, /Missing card/);
});

/* ── Adapters and files ── */

test('the LangChain and MCP adapters build one schema from the inputs', () => {
  const shape = z.object(zodShape({ properties: { quantity: { type: 'number' }, note: { type: 'string' } }, required: ['quantity'] }, z));
  assert.equal(shape.safeParse({ quantity: 2 }).success, true);
  assert.equal(shape.safeParse({ note: 'x' }).success, false);
  assert.equal(shape.safeParse({ quantity: 2, note: null }).success, true);
});

test('a bundle round-trips, and a bad tool in it is named, not thrown', () => {
  const bundle = toolBundle([normalizeDefinition(own()), def('staff_lists')]);
  assert.equal(bundle.format, 'alayon.tools/1');
  assert.ok(!JSON.stringify(bundle).includes('secret"'), 'no secret travels');
  const back = readBundle(JSON.parse(JSON.stringify({ ...bundle, tools: [...bundle.tools, { name: 'custom.bad', kind: 'api', description: 'x', config: {} }] })), { origin: 'default' });
  assert.deepEqual(back.tools.map((t) => t.name), ['custom.points', 'staff_lists']);
  assert.deepEqual(back.problems.map((p) => p.name), ['custom.bad']);
  assert.deepEqual(JSON.parse(JSON.stringify(back.tools[1])), JSON.parse(JSON.stringify(def('staff_lists'))));
});

test('a staff-only tool is not offered on a customer Channel', async () => {
  const tools = await import('../src/tools/index.js');
  const names = () => tools.toolsCatalog().map((t) => t.name);
  assert.ok(names().includes('customers_lists'), 'staff see it outside a Turn');
  await tools.withToolAudience('customer', async () => {
    assert.ok(!names().includes('customers_lists') && names().includes('product_informations'));
    const r = await tools.runTool('customers_lists', { args: {} });
    assert.deepEqual([r.ok, r.error], [false, 'tool_staff_only']);
    assert.match(r.message, /staff only/);
  });
});
