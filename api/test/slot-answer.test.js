// Strict mode treats an answer to the agent's own slot question as grounded; slotsAnswered
// is how a turn is recognised as that answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { declinedSlots, slotsAnswered } from '../src/langchain/sessionSlots.js';

const intent = { name: 'order_create', slot_schema: [{ name: 'quantity' }, { name: 'size' }, 'contact_number'] };

test('a new value for a declared slot is an answer', () => {
  assert.deepEqual(slotsAnswered({}, { quantity: 2 }, intent), ['quantity']);
  assert.deepEqual(slotsAnswered({ quantity: 2 }, { quantity: 3 }, intent), ['quantity']);
});

test('unchanged, undeclared, empty and contact values are not', () => {
  assert.deepEqual(slotsAnswered({ quantity: 2 }, { quantity: 2 }, intent), []);
  assert.deepEqual(slotsAnswered({}, { notes: 'x', size: '  ' }, intent), []);
  assert.deepEqual(slotsAnswered({}, { contact_number: '09170000000' }, intent), []);
  assert.deepEqual(slotsAnswered({}, { quantity: 2 }, null), []);
});

test('a slot schema stored as JSON text works', () => {
  assert.deepEqual(slotsAnswered({}, { size: 'slim' }, { slot_schema: JSON.stringify(['size']) }), ['size']);
});

test('a declined order drops its own details and keeps who the customer is', () => {
  const order = { slot_schema: [{ name: 'item' }, { name: 'quantity' }, { name: 'address' }, 'contact_number'] };
  assert.deepEqual(declinedSlots(order, { item: 'tubig', quantity: 2, schedule: 'bukas', contact_number: '0917' }).sort(), ['item', 'quantity', 'schedule']);
  assert.deepEqual(declinedSlots(null, { size: 'slim' }), ['size']);
  assert.deepEqual(declinedSlots(null, null), []);
});
