// POS integration helpers and the grounding guard. No POS server or database needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { phoneKey, posPhone, matchProducts, php, pesos } from '../src/pos/data.js';
import { parseSchedule, RENAMED_TOOLS, defaultToolsFor } from '../src/tools/defaults.js';
import { groundCheck } from '../src/ai/guards/grounding.js';

test('phones match by their last 10 digits in every PH form', () => {
  for (const p of ['0917 555 0548', '09175550548', '+63 917 555 0548', '639175550548', '9175550548']) {
    assert.equal(phoneKey(p), '9175550548');
  }
  assert.equal(posPhone('+639175550548'), '0917 555 0548');
  assert.equal(phoneKey(''), null);
});

test('money: POS centavos to pesos and display', () => {
  assert.equal(pesos(3000), 30);
  assert.equal(php(3000), '₱30.00');
  assert.equal(php(123456), '₱1,234.56');
});

test('product matching understands gallon sizes and product words', () => {
  const products = [
    { name: 'Refill · 5-gal round', category: 'Refills', price_cents: 3000 },
    { name: 'Refill · 5-gal slim', category: 'Refills', price_cents: 3000 },
    { name: 'Alkaline refill · 5-gal round', category: 'Refills', price_cents: 4500 },
    { name: 'Tube ice 2kg', category: 'Bottled & ice', price_cents: 4000 },
  ];
  assert.equal(matchProducts(products, '5 gallon slim')[0].name, 'Refill · 5-gal slim');
  assert.equal(matchProducts(products, 'alkaline')[0].name, 'Alkaline refill · 5-gal round');
  assert.equal(matchProducts(products, 'ice')[0].name, 'Tube ice 2kg');
  assert.equal(matchProducts(products, '').length, 4);
});

test('delivery schedule words become Manila dates', () => {
  assert.equal(parseSchedule('2026-12-08'), '2026-12-08');
  assert.match(parseSchedule('bukas po'), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(parseSchedule('next week siguro'), null);
  assert.ok(parseSchedule('bukas') > parseSchedule('ngayon'));
});

test('old tool names map to the default tools; Alayon Water tools are gone', () => {
  assert.equal(RENAMED_TOOLS['water.order.create'], 'order_create');
  assert.equal(RENAMED_TOOLS['water.products.list'], 'product_informations');
  assert.equal(RENAMED_TOOLS['subscription.create'], null);
  const all = defaultToolsFor(null).map((t) => t.name);
  for (const name of Object.values(RENAMED_TOOLS).filter(Boolean)) assert.ok(all.includes(name), `${name} is a default tool`);
  assert.ok(!all.some((n) => /\.|water|galoan|referral|subscription/.test(n)), 'snake_case names, no Alayon Water tools');
});

test('every store gets the generic tools; the rest follow the POS business type', () => {
  const names = (type) => defaultToolsFor(type).map((t) => t.name);
  for (const type of ['RETAIL', 'RESTAURANT', 'LAUNDRY', 'WATER_REFILLING']) {
    for (const generic of ['product_informations', 'order_history', 'customers_lists', 'staff_lists', 'store_information']) {
      assert.ok(names(type).includes(generic), `${type} has ${generic}`);
    }
  }
  assert.ok(names('WATER_REFILLING').includes('container_balance') && names('LPG_REFILLING').includes('recurring_deliveries'));
  assert.ok(!names('RESTAURANT').includes('container_balance'));
  assert.ok(names('LAUNDRY').includes('laundry_pickup_schedule') && !names('LAUNDRY').includes('order_create'));
  assert.ok(!names('RETAIL').includes('laundry_price_list'));
  assert.ok(names('WHOLESALE').includes('bulk_pricing'));
});

test('grounding: numbers inside ids and timestamps do not verify a claim', () => {
  const contextBlock = JSON.stringify({
    tool_result: { data: { product_id: '41131624-9945-5cec-a766-f776dbb156c9', price_display: '₱30.00', created_at: '2026-11-28T15:52:46.971Z' } },
  });
  assert.deepEqual(groundCheck('The slim refill is ₱30.00.', { slots: {}, contextBlock }).unverified, []);
  assert.deepEqual(groundCheck('The slim refill is PHP 120.', { slots: {}, contextBlock }).unverified, ['120']);
  assert.deepEqual(groundCheck('Delivery at 15:52 on the 28th', { slots: {}, contextBlock }).ok, false);
});

test('grounding: phones and order references match whatever the format', () => {
  const contextBlock = JSON.stringify({ customer: { phone: '0917 555 0548' }, order: { reference: 'RF-20261205-0003' } });
  assert.equal(groundCheck('We will call 09175550548.', { slots: {}, contextBlock }).ok, true);
  assert.equal(groundCheck('Your order RF-20261205-0003 is queued.', { slots: {}, contextBlock }).ok, true);
  assert.equal(groundCheck('Your order RF-20261205-0009 is queued.', { slots: {}, contextBlock }).ok, false);
});

test('grounding: a single-digit count next to a unit word must come from the data', () => {
  const contextBlock = JSON.stringify({ tool_result: { data: { containers_out: 3 } } });
  assert.equal(groundCheck('May 3 galon pa po kayo sa amin.', { slots: {}, contextBlock }).ok, true);
  assert.deepEqual(groundCheck('May 1 galon pa po kayo sa amin.', { slots: {}, contextBlock }).unverified, ['1']);
  assert.equal(groundCheck('Step 1: send your address.', { slots: {}, contextBlock }).ok, true);
});

test('compose: a reply may not claim an order was placed unless a write ran', async () => {
  const { claimsCompletedWrite } = await import('../src/langchain/compose.js');
  assert.equal(claimsCompletedWrite('Got it, your order for 3 galon has been placed.'), true);
  assert.equal(claimsCompletedWrite('Naipasok na po ang order ninyo.'), true);
  assert.equal(claimsCompletedWrite('Your order RF-20261205-0003 is queued for tomorrow.'), false);
  assert.equal(claimsCompletedWrite('Paumanhin po, hindi pa po naipasok ang inyong request.'), false);
});

test('slots: an explicit count or size in the message is read deterministically', async () => {
  const { explicitOrderSlots } = await import('../src/langchain/sessionSlots.js');
  assert.deepEqual(explicitOrderSlots('Order po ulit ako ng 3 galon na slim, deliver bukas'), { quantity: 3, size: 'slim', schedule: 'bukas' });
  assert.deepEqual(explicitOrderSlots('Order ulit hin 2 ka galon, padara buwas'), { quantity: 2, schedule: 'buwas' });
  assert.deepEqual(explicitOrderSlots('Mag-order po ulit kami ng 2 slim'), { quantity: 2, size: 'slim' });
  // "5 gallon slim" is the container size, not five of them.
  assert.deepEqual(explicitOrderSlots('Magkano po ang refill ng 5 gallon slim?'), { size: 'slim' });
  assert.deepEqual(explicitOrderSlots('Opo, ituloy nyo po'), {});
});

test('inside a container a localhost POS URL points at the host', async () => {
  const { posBaseUrl } = await import('../src/pos/client.js');
  assert.equal(posBaseUrl('http://localhost:4000/api/v1/', { inContainer: true }), 'http://host.docker.internal:4000/api/v1');
  assert.equal(posBaseUrl('http://127.0.0.1:4000/api/v1', { inContainer: true }), 'http://host.docker.internal:4000/api/v1');
  assert.equal(posBaseUrl('http://localhost:4000/api/v1', { inContainer: false }), 'http://localhost:4000/api/v1');
  assert.equal(posBaseUrl('https://pos.example.com/api/v1', { inContainer: true }), 'https://pos.example.com/api/v1');
});
