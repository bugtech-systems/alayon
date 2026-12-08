// Typed agent memory: schemas, storage mapping, prompt blocks, the price guard and
// who may write. No database: every function here is pure, and the policy checks
// stop requests before a route touches Postgres.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:1/none';
process.env.JWT_SECRET ||= 'test-secret-'.padEnd(48, 'x');
process.env.SERVICE_TOKEN ||= 'svc-token-'.padEnd(40, 'y');

const { Procedure, Knowledge, Example, Phrasing, liveNumberIn, placeholdersIn, issues } = await import('../src/memory/schemas.js');
const { rowFor, recordFor, procedureRecord, KIND_FOR } = await import('../src/memory/store.js');
const { renderProcedure, renderFacts, renderStyleExamples, memoryUsed, catalogProducts, checkPrices, priceMentions, priceListReply } = await import('../src/memory/prompt.js');
const { memoryBucket, knowledgeIsCurrent } = await import('../src/langchain/retrieve.js');
const { routePolicy } = await import('../src/auth/middleware.js');

/* ── Schemas ──────────────────────────────────────────────── */

test('procedure: steps with tools, requirements and branches validate; a branch to a missing step does not', () => {
  const ok = Procedure.safeParse({
    intent: 'order_create', goal: 'Place a refill order the customer confirmed',
    preconditions: ['customer is known'],
    steps: [
      { instruction: 'Get the quantity and the day', requires: ['slots.quantity', 'slots.delivery_date'] },
      { instruction: 'Quote the order', tool: 'water.order.quote', args_map: { quantity: '{{slots.quantity}}' }, on_failure: 3 },
      { instruction: 'Ask a person to call back', next_intent: 'human_handoff' },
    ],
  });
  assert.equal(ok.success, true, JSON.stringify(ok.error?.issues));
  assert.equal(ok.data.status, 'draft');
  assert.deepEqual(ok.data.steps[0].args_map, {});
  const bad = Procedure.safeParse({ intent: 'order_create', goal: 'x', steps: [{ instruction: 'a', on_success: 4 }] });
  assert.equal(bad.success, false);
  assert.match(issues(bad.error)[0].message, /step 4 does not exist/);
  assert.equal(Procedure.safeParse({ intent: 'Order Create', goal: 'x', steps: [{ instruction: 'a' }] }).success, false);
  assert.equal(Procedure.safeParse({ intent: 'order_create', goal: 'x', steps: [] }).success, false);
});

test('knowledge: one statement, no live numbers; the error names the POS tool', () => {
  assert.equal(Knowledge.safeParse({ subject: 'Delivery hours', fact: 'We deliver from 7 AM to 6 PM, Monday to Saturday.' }).success, true);
  const price = Knowledge.safeParse({ subject: 'Refill price', fact: 'A 5-gallon refill costs PHP 45.' });
  assert.equal(price.success, false);
  assert.equal(issues(price.error)[0].tool, 'water.products.list');
  for (const fact of ['Refill is ₱45 per gallon', 'Slim is 30 pesos', 'Round gallon P25 only']) {
    assert.equal(liveNumberIn(fact)?.kind, 'price', fact);
  }
  assert.equal(liveNumberIn('Ang balance ni Juan ay 350')?.tool, 'account.summary');
  assert.equal(liveNumberIn('We have 12 slim containers in stock')?.tool, 'water.inventory');
  assert.equal(liveNumberIn('We accept GCash and cash on delivery'), null);
  assert.equal(liveNumberIn('Deliveries within 5 km of the store are free'), null);
  const two = Knowledge.safeParse({ subject: 'Hours', fact: 'We open at 7. We close at 6.' });
  assert.equal(two.success, false);
  assert.match(issues(two.error)[0].message, /one statement/);
  const window = Knowledge.safeParse({ subject: 'Promo', fact: 'Free delivery this week', valid_from: '2026-12-10', valid_until: '2026-12-01' });
  assert.equal(window.success, false);
});

test('example: template placeholders are slots, tool fields or customer fields only', () => {
  const ok = Example.safeParse({
    intent: 'order_status', stage: 'respond', language: 'taglish', tone: ['warm'],
    customer: 'Nasaan na po order ko?', reply: 'Papunta na po ang inyong order.',
    template: 'Papunta na po ang order {{tool.water.order.status.reference}}, {{customer.name}}.',
  });
  assert.equal(ok.success, true, JSON.stringify(ok.error?.issues));
  assert.deepEqual(placeholdersIn(ok.data.template).map((p) => p.source), ['tool', 'customer']);
  const bad = Example.safeParse({ intent: 'order_status', customer: 'a', reply: 'b', template: 'Hi {{name}}' });
  assert.equal(bad.success, false);
  assert.match(issues(bad.error)[0].message, /unknown placeholder/);
  assert.equal(Example.safeParse({ intent: 'order_status', customer: 'a', reply: 'b', stage: 'later' }).success, false);
});

test('phrasing: intent and text, optional previous intent', () => {
  assert.equal(Phrasing.safeParse({ intent: 'product_information', text: 'magkano po isang galon' }).success, true);
  assert.equal(Phrasing.safeParse({ intent: 'product_information', text: '' }).success, false);
  assert.equal(Phrasing.safeParse({ intent: 'product_information', text: 'x', extra: 1 }).success, false);
});

/* ── Storage mapping ──────────────────────────────────────── */

test('storage: each type maps to the ai_training kind retrieval reads, and back', () => {
  assert.deepEqual(KIND_FOR, { knowledge: 'knowledge', example: 'example', phrasing: 'promoted' });
  const k = Knowledge.parse({ subject: 'Payment', fact: 'We accept GCash.', intents: ['payment_methods'] });
  const kr = rowFor('knowledge', k);
  assert.equal(kr.kind, 'knowledge');
  assert.equal(kr.user_text, 'We accept GCash.');
  assert.equal(kr.current_intent, 'payment_methods');
  const e = Example.parse({ intent: 'order_status', customer: 'Nasaan na?', reply: 'Papunta na po.' });
  const er = rowFor('example', e);
  assert.deepEqual([er.kind, er.user_text, er.response_text], ['example', 'Nasaan na?', 'Papunta na po.']);
  const p = Phrasing.parse({ intent: 'order_status', text: 'nasaan na po', prev_intent: 'order_create' });
  const pr = rowFor('phrasing', p);
  assert.deepEqual([pr.kind, pr.prev_intent, pr.metadata.match.prev.mode], ['promoted', 'order_create', 'exact']);
  const back = recordFor({ id: 'ex_1', memory_type: 'example', content: e, is_active: true, metadata: {}, created_at: '1', updated_at: '2' });
  assert.equal(back.reply, 'Papunta na po.');
  assert.equal(back.id, 'ex_1');
  // A row from before m007 still reads as a record.
  const legacy = recordFor({ id: 'trn_1', memory_type: 'knowledge', content: {}, user_text: 'Open daily', intent: null, scope: 'general', metadata: { needs_review: true } });
  assert.equal(legacy.fact, 'Open daily');
  assert.equal(legacy.needs_review, true);
});

test('retrieval buckets: memory_type decides, older rows fall back to kind', () => {
  assert.equal(memoryBucket({ memory_type: 'phrasing', kind: 'promoted' }), 'promoted');
  assert.equal(memoryBucket({ memory_type: 'knowledge', kind: 'knowledge' }), 'knowledge');
  assert.equal(memoryBucket({ memory_type: null, kind: 'faq' }), 'knowledge');
  assert.equal(memoryBucket({ memory_type: null, kind: 'rag' }), 'knowledge');
  assert.equal(memoryBucket({ memory_type: 'example', kind: 'example' }), 'example');
  assert.equal(memoryBucket({ memory_type: null, kind: 'note' }), null);
  const now = Date.parse('2026-12-08T00:00:00Z');
  assert.equal(knowledgeIsCurrent({ content: { valid_until: Date.parse('2026-12-01') } }, now), false);
  assert.equal(knowledgeIsCurrent({ content: { valid_from: Date.parse('2026-12-20') } }, now), false);
  assert.equal(knowledgeIsCurrent({ content: { valid_from: Date.parse('2026-12-01'), valid_until: Date.parse('2026-12-31') } }, now), true);
  assert.equal(knowledgeIsCurrent({ content: {} }, now), true);
});

/* ── Prompt blocks ────────────────────────────────────────── */

const proc = procedureRecord(
  { id: 'proc_1', intent_name: 'order_create', version: 2, status: 'active', goal: 'Place a confirmed order', preconditions: ['customer is known'], created_at: 1, updated_at: 1 },
  [
    { step_no: 1, instruction: 'Ask for quantity', prerequisites: [], args_map: {} },
    { step_no: 2, description: 'Quote it', tool_name: 'water.order.quote', args_map: { quantity: '{{slots.quantity}}' }, prerequisites: ['slots.quantity'], next_on_failure: 1 },
  ],
);

test('prompt: procedure, facts and examples carry their ids', () => {
  const p = renderProcedure(proc);
  assert.match(p, /id=proc_1 · intent=order_create · v2/);
  assert.match(p, /Goal: Place a confirmed order/);
  assert.match(p, /2\. Quote it · tool water\.order\.quote \{"quantity":"\{\{slots\.quantity\}\}"\} · needs slots\.quantity · if it fails go to step 1/);
  assert.equal(renderProcedure(null), '');
  const facts = renderFacts([{ id: 'kn_1', content: { subject: 'Hours', fact: 'Open 7 to 6' } }, { id: 'trn_2', user_text: 'GCash accepted' }]);
  assert.equal(facts, '[kn_1] Hours: Open 7 to 6\n[trn_2] GCash accepted');
  const style = renderStyleExamples([{ id: 'ex_1', content: { customer: 'Magkano?', reply: 'Ito po ang presyo', stage: 'respond', tone: ['warm'], template: 'Ang {{tool.water.products.list.name}} ay …' } }]);
  assert.match(style, /^\[ex_1\] \(stage respond · tone warm\)/);
  assert.match(style, /TEMPLATE: Ang \{\{tool/);
  assert.deepEqual(memoryUsed({ procedure: proc, knowledge: [{ id: 'kn_1' }], examples: [{ id: 'ex_1' }], promoted: [{ id: 'ph_1' }] }), {
    procedure: { id: 'proc_1', intent: 'order_create', version: 2 }, facts: ['kn_1'], examples: ['ex_1'], phrasings: ['ph_1'],
  });
});

/* ── Price guard ──────────────────────────────────────────── */

const catalogRun = {
  tool: 'water.products.list', ok: true,
  result: { ok: true, data: { products: [
    { name: '5 Gallon Round Refill', category: 'Refill', price_php: 45, price_display: 'PHP 45.00' },
    { name: 'Slim Container Refill', category: 'Refill', price_php: 40, price_display: 'PHP 40.00' },
    { name: 'Alkaline Refill', category: 'Refill', price_php: 60, price_display: 'PHP 60.00' },
    { name: 'Water Dispenser', category: 'Appliance', price_php: 220, price_display: 'PHP 220.00' },
  ] } },
};
const products = catalogProducts({ toolRuns: [catalogRun] });

test('price guard: reads products from the catalog tools only', () => {
  assert.equal(products.length, 4);
  assert.deepEqual(catalogProducts({ toolRuns: [{ tool: 'account.summary', ok: true, result: { data: { products: [{ name: 'x', price_php: 1 }] } } }] }), []);
  assert.deepEqual(priceMentions('Ang slim po ay PHP 40.00. Ang round ay ₱45 at alkaline 60 pesos.').map((m) => m.amount), [40, 45, 60]);
});

test('price guard: a price must be the price of the product the sentence names', () => {
  assert.equal(checkPrices('Ang 5 gallon round refill po ay PHP 45.00.', products).ok, true);
  assert.equal(checkPrices('Slim container refill: PHP 40. Alkaline refill: PHP 60.', products).ok, true);
  // 220 is a catalog price, but not the round refill's.
  const wrong = checkPrices('Ang isang galon round refill ay PHP 220.00 lang po.', products);
  assert.equal(wrong.ok, false);
  assert.equal(wrong.wrong[0].amount, 220);
  // A price nowhere in the catalog.
  assert.equal(checkPrices('Ang bottled water ay PHP 15.00.', products).ok, false);
  // No catalog this turn: this guard stays out of it.
  assert.deepEqual(checkPrices('PHP 999', []), { checked: false, ok: true, wrong: [] });
});

test('price guard: the replacement answer lists catalog prices, closest to the question first', () => {
  const r = priceListReply(products, 'magkano po ang slim');
  assert.match(r, /^Ito po ang aming kasalukuyang presyo:\n- Slim Container Refill: PHP 40\.00/);
  assert.equal(checkPrices(r, products).ok, true);
  assert.match(priceListReply(products, 'how much is alkaline', { language: 'english' }), /^Here are our current prices:\n- Alkaline Refill: PHP 60\.00/);
});

/* ── Who may write ────────────────────────────────────────── */

function policy(role, method, path) {
  let status = null; let passed = false;
  const res = { status(s) { status = s; return { json: () => {} }; } };
  routePolicy({ user: { role }, method, path, body: {} }, res, () => { passed = true; });
  return passed ? 200 : status;
}

test('policy: cashiers read memory, editors write it, only owners and managers activate a procedure', () => {
  assert.equal(policy('cashier', 'GET', '/memory/knowledge'), 200);
  assert.equal(policy('cashier', 'POST', '/memory/knowledge'), 403);
  assert.equal(policy('cashier', 'DELETE', '/memory/examples/ex_1'), 403);
  assert.equal(policy('trainer', 'POST', '/memory/knowledge'), 200);
  assert.equal(policy('trainer', 'PUT', '/memory/procedures/proc_1'), 200);
  assert.equal(policy('trainer', 'POST', '/memory/procedures/proc_1/activate'), 403);
  assert.equal(policy('manager', 'POST', '/memory/procedures/proc_1/activate'), 200);
  assert.equal(policy('owner', 'POST', '/memory/phrasings/import'), 200);
});
