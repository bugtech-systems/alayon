// The classifier's retry prompt (classify.js shortPickPrompt): names and descriptions only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { shortPickPrompt } from '../src/langchain/classify.js';

test('the retry prompt lists every allowed intent with its description and asks for JSON', () => {
  const p = shortPickPrompt([{ name: 'order_create', description: 'Place a water order' }, { name: 'product_information', metadata: { description: 'Prices\n and sizes' } }, {}]);
  assert.match(p, /- order_create: Place a water order/);
  assert.match(p, /- product_information: Prices and sizes/);
  assert.match(p, /"intent"/);
  assert.equal(p.split('\n- ').length, 3);
});
