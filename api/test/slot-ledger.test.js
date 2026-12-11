// The slot ledger (api/src/session/slots.js): priority, provenance, tool results with their age,
// one argument syntax, and the two storage adapters.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  openLedger, canonicalRef, canonicalArgMap, bindArgMap, memorySlotStore, editSlots, storedLedger, resultKey,
} from '../src/session/slots.js';

const clock = (t = 1000) => { const c = () => t; c.tick = (ms) => { t += ms; }; return c; };

test('the customer\'s words beat a tool result, which beats the POS record, which beats a Store default', () => {
  const now = clock();
  const l = openLedger({}, { now, defaults: { address: 'store pickup' }, customer: { id: 'c1', first_name: 'Ana' } });
  l.hydrate();
  assert.equal(l.get('address'), 'store pickup');
  assert.equal(l.sourceOf('first_name'), 'pos_customer');
  assert.equal(l.set('address', 'Purok 3', 'pos_customer'), true, 'the POS record beats a default');
  assert.equal(l.set('address', 'Purok 4', 'tool'), true, 'a tool result beats the POS record');
  assert.equal(l.set('address', 'Blk 9 Lot 2', 'customer'), true, 'the customer beats a tool');
  assert.equal(l.set('address', 'Purok 5', 'tool'), false, 'a tool never replaces what the customer said');
  assert.equal(l.get('address'), 'Blk 9 Lot 2');
  assert.equal(l.set('address', 'Blk 10', 'customer'), true, 'the customer may correct themself');
  assert.equal(l.get('address'), 'Blk 10');
  const kept = l.history().find((h) => h.kept);
  assert.equal(kept.kept_source, 'customer');
});

test('values saved before the ledger count as the customer\'s; hydrate fills only what is empty', () => {
  const l = openLedger({ slots: { first_name: 'Ben', quantity: 2 } }, { contactNumber: '09171234567', customer: { id: 'c9', first_name: 'Benjamin', status: 'x', email: 'b@x.ph' } });
  l.hydrate();
  assert.equal(l.get('first_name'), 'Ben');
  assert.equal(l.get('contact_number'), '09171234567');
  assert.equal(l.get('phone'), '9171234567');
  assert.equal(l.get('customer_id'), 'c9');
  assert.equal(l.get('email'), 'b@x.ph');
  assert.equal(l.get('status'), undefined, 'only the contact fields of the record are slots');
});

test('a tool result is kept with its age, saves its declared outputs, and is reused while fresh', () => {
  const now = clock();
  const l = openLedger({ slots: { quantity: 3 } }, { now });
  const set = l.applyToolResult({ tool: 'order_quote', args: { quantity: 3, size: 'slim' },
    result: { ok: true, data: { product_id: 'p1', total_php: 120, quantity: 9 } }, saves: { product_id: 'product_id', quantity: 'quantity', total: 'total_php' } });
  assert.deepEqual(set.sort(), ['product_id', 'total']);
  assert.equal(l.get('quantity'), 3, 'a declared output never replaces what the customer said');
  assert.equal(l.sourceOf('product_id'), 'tool');
  assert.ok(l.freshResult('order_quote', { size: 'slim', quantity: 3 }), 'argument order does not matter');
  now.tick(6 * 60 * 1000);
  assert.equal(l.freshResult('order_quote', { quantity: 3, size: 'slim' }), null, 'too old');
  assert.equal(l.freshResult('order_quote', { quantity: 3, size: 'slim' }, 10 * 60 * 1000)?.data.product_id, 'p1');
  l.applyToolResult({ tool: 'order_quote', args: { quantity: 1 }, result: { ok: false, message: 'sold out' }, saves: ['product_id'] });
  assert.equal(l.freshResult('order_quote', { quantity: 1 }), null, 'a failed call is not reused');
});

test('one argument syntax, with the older forms read the same way', () => {
  assert.equal(canonicalRef('quantity', { bareIsSlot: true }), '{{slots.quantity}}');
  assert.equal(canonicalRef('$quantity'), '{{slots.quantity}}');
  assert.equal(canonicalRef('${quantity}'), '{{slots.quantity}}');
  assert.equal(canonicalRef('{{quantity}}'), '{{slots.quantity}}');
  assert.equal(canonicalRef({ $slot: 'size' }), '{{slots.size}}');
  assert.equal(canonicalRef('quantity'), 'quantity', 'outside an argument map a bare word is text');
  assert.deepEqual(canonicalArgMap({ qty: 'quantity', note: 'Order {{slots.size}}' }, ['quantity', 'size']),
    { qty: '{{slots.quantity}}', note: 'Order {{slots.size}}' });
  assert.deepEqual(canonicalArgMap({ quantity: 'qty' }, ['quantity']), { qty: '{{slots.quantity}}' }, 'a map written the other way round is turned around');

  const l = openLedger({ slots: { quantity: 3, size: 'slim' } }, { customer: { first_name: 'Ana' } });
  l.applyToolResult({ tool: 'water.order.quote', args: {}, result: { ok: true, data: { product_id: 'p7' } } });
  assert.deepEqual(l.bindArgs({
    quantity: '{{slots.quantity}}', product_id: '{{tool.water.order.quote.product_id}}', note: 'Para kay {{customer.first_name}}, {{slots.size}}', empty: '{{slots.nothing}}',
  }), { quantity: 3, product_id: 'p7', note: 'Para kay Ana, slim' });
  assert.deepEqual(l.bindArgs({ quantity: 'quantity' }, {}, { bareIsSlot: true }), { quantity: 3 });
  assert.deepEqual(bindArgMap({ n: '{{slots.n}}' }, { slots: { n: 0 } }), { n: 0 }, 'zero is a value');
});

test('the history says what changed and why; removing a slot is recorded too', () => {
  const l = openLedger({ slots: { quantity: 2 } });
  l.set('quantity', 3, 'customer', { reason: 'explicit' });
  l.remove(['quantity'], { reason: 'order placed' });
  const h = l.history();
  assert.deepEqual(h.map((x) => [x.slot, x.from, x.to, x.reason]), [['quantity', 2, 3, 'explicit'], ['quantity', 3, undefined, 'order placed']]);
  assert.equal(l.has('quantity'), false);
});

test('the in-memory adapter round-trips what the session keeps', async () => {
  const store = memorySlotStore({ s1: storedLedger({ slots: { size: 'round' }, flow_state: {} }) });
  await editSlots(store, 's1', (l) => { l.set('size', 'slim', 'staff'); l.applyToolResult({ tool: 't', args: {}, result: { ok: true, data: {} } }); });
  const saved = await store.load('s1');
  assert.equal(saved.slots.size, 'slim');
  assert.equal(saved.slot_sources.size.source, 'staff');
  assert.ok(saved.tool_results[resultKey('t', {})]);
  assert.equal(await editSlots(store, 'missing', () => {}), null);
});
