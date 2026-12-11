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

test('a picked intent with confidence 0 (the schema placeholder copied back) gets a short pick', async () => {
  const { pickedWithoutConfidence } = await import('../src/langchain/classify.js');
  const allowed = ['greeting', 'product_information'];
  assert.equal(pickedWithoutConfidence({ intent: 'greeting', confidence: 0 }, allowed), true);
  assert.equal(pickedWithoutConfidence({ intent: 'greeting', confidence: '0.0' }, allowed), true);
  assert.equal(pickedWithoutConfidence({ intent: 'greeting' }, allowed), true);
  assert.equal(pickedWithoutConfidence({ intent: 'greeting', confidence: 0.82 }, allowed), false);
  assert.equal(pickedWithoutConfidence({ intent: 'unknown', confidence: 0 }, allowed), false);
});
