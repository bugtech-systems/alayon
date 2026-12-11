// Tool results reach the reply: a list a default tool returns (products, customers, orders)
// is shown to the composer item by item, and the reply template's {{found}} lists the items.
import test from 'node:test';
import assert from 'node:assert/strict';
import { composeTurn } from '../src/langchain/compose.js';
import { factsOf, checkPlanSources } from '../src/langchain/responsePlan.js';
import { itemLine, listLines } from '../src/langchain/toolData.js';

const products = {
  products: [
    { id: 'p1', name: 'Adobo rice meal', price_cents: 12000, price_display: 'PHP 120.00', sold_out: false, category: 'Meals' },
    { id: 'p2', name: 'Iced tea', price_cents: 3500, price_display: 'PHP 35.00', sold_out: true },
  ],
  total: 2, currency: 'PHP',
};

const base = {
  userText: 'Ano pong meron kayo?', intent: { name: 'product_information', slot_schema: [] }, session: { id: 's1' },
  mergedSlots: {}, missingSlots: [], slotSchema: [], action: 'respond', settings: {},
  promoted: [], knowledge: [], examples: [], rag: [], recentReplies: [], turnContext: [], overrides: { model: 'test' },
};

test('the composer sees every listed item, not just how many there are', async () => {
  let prompt = '';
  const run = { tool: 'product_informations', ok: true, result: { ok: true, message: '2 products.', data: products }, data: products };
  await composeTurn({
    ...base,
    toolResult: { tool: 'product_informations', ok: true, message: '2 products.', data: products },
    toolContext: { runs: [], fields: products },
    allToolRuns: [run],
    generate: async (a) => { prompt = a.prompt; return { text: 'Meron po kaming Adobo rice meal sa PHP 120.00.' }; },
  });
  assert.match(prompt, /# TOOL RESULT/);
  assert.match(prompt, /products \(2\):/);
  assert.match(prompt, /- Adobo rice meal, price: PHP 120\.00, category: Meals/);
  assert.match(prompt, /- Iced tea, price: PHP 35\.00 \(sold out\)/);
  assert.doesNotMatch(prompt, /\[2 items\]/);
  // Ids and raw cents are for code, not the reply.
  assert.doesNotMatch(prompt, /p1|12000/);
});

test('each step of a tool chain shows its items too', async () => {
  let prompt = '';
  const customers = { total: 1, customers: [{ id: 'c1', name: 'Juan Dela Cruz', phone: '09171234567', balance_php: '0.00' }] };
  await composeTurn({
    ...base,
    toolResult: { tool: 'order_history', ok: true, message: 'No orders.', data: { orders: [] } },
    allToolRuns: [
      { tool: 'customers_lists', ok: true, result: { ok: true, data: customers }, data: customers },
      { tool: 'order_history', ok: true, result: { ok: true, data: { orders: [] } }, data: { orders: [] } },
    ],
    generate: async (a) => { prompt = a.prompt; return { text: 'Wala pa pong order si Juan.' }; },
  });
  assert.match(prompt, /# TOOL CHAIN[\s\S]*step 1 customers_lists[\s\S]*- Juan Dela Cruz, balance_php: 0\.00, phone: 09171234567/);
  assert.match(prompt, /orders: none/);
});

test('{{found}} lists the items, and the source check keeps them', () => {
  const run = { tool: 'product_informations', ok: true, data: products };
  const found = factsOf(run);
  assert.deepEqual(found.filter((f) => f.label !== 'Total' && f.label !== 'Currency').map((f) => [f.label, f.value]), [
    ['Products', '2'], ['Adobo rice meal', 'PHP 120.00'], ['Iced tea', 'PHP 35.00'],
  ]);
  const { plan, dropped } = checkPlanSources({ found }, { toolRuns: [run] });
  assert.equal(dropped.length, 0);
  assert.equal(plan.found.length, found.length);
});

test('a long list says how many were left out; a custom tool\'s rows still read', () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ sku: `S${i}`, on_hand: i }));
  const lines = listLines(rows, { max: 15 });
  assert.equal(lines.length, 16);
  assert.match(lines.at(-1), /5 more not shown/);
  assert.equal(itemLine({ sku: 'S1', on_hand: 4 }), 'sku: S1, on_hand: 4');
});
