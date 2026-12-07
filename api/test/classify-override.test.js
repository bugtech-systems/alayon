import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickPromotedOverride } from '../src/langchain/classify.js';

const allowed = ['product_information', 'account_container_status'];
const promoted = [
  { intent: 'account_container_status', score: 1 },
  { intent: 'product_information', score: 0.8 },
];

test('promoted override: a near-exact promoted match beats the model guess', () => {
  assert.deepEqual(pickPromotedOverride(promoted, allowed, {}, 'product_information'),
    { intent: 'account_container_status', score: 1 });
});

test('promoted override: not while a slot or confirmation is awaited', () => {
  assert.equal(pickPromotedOverride(promoted, allowed, { awaiting: 'quantity' }, 'product_information'), null);
  assert.equal(pickPromotedOverride(promoted, allowed, { pending_action: { tool: 'x' } }, 'product_information'), null);
});

test('promoted override: needs a high score and an allowed intent', () => {
  assert.equal(pickPromotedOverride([{ intent: 'account_container_status', score: 0.85 }], allowed, {}, 'x'), null);
  assert.equal(pickPromotedOverride(promoted, ['product_information'], {}, 'product_information'), null);
  assert.equal(pickPromotedOverride(promoted, allowed, {}, 'account_container_status'), null);
});

test('promoted override: a strong match wins when the model pick has no comparable support', () => {
  const hints = [{ intent: 'order_create', score: 0.93 }, { intent: 'order_create', score: 0.92 }];
  const names = ['order_create', 'order_cancel'];
  assert.deepEqual(pickPromotedOverride(hints, names, {}, 'order_cancel'), { intent: 'order_create', score: 0.93 });
  // The model's pick is backed by an approved example almost as close: keep the model.
  const backed = [...hints, { intent: 'order_cancel', score: 0.91 }];
  assert.equal(pickPromotedOverride(backed, names, {}, 'order_cancel'), null);
});
