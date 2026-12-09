// Intent candidates: the intents a turn nearly picked, merged from the classifier,
// retrieval and conversation transitions (langchain/candidates.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCandidates } from '../src/langchain/candidates.js';

test('merges classifier, retrieval and transitions into one score per intent', () => {
  const out = buildCandidates({
    classification: { intent: 'order_create', confidence: 0.62 },
    retrieval: {
      promoted: [{ intent: 'order_create', score: 0.55 }, { intent: 'water_price', score: 0.71 }],
      examples: [{ intent: 'water_price', composite_score: 0.64 }],
      knowledge: [{ intent: null, score: 0.9 }],
      nextIntentCandidates: [{ intent: 'delivery_schedule', score: 0.4 }],
    },
  });
  assert.deepEqual(out.map((c) => c.intent), ['water_price', 'order_create', 'delivery_schedule']);
  assert.equal(out[0].score, 0.71);
  assert.deepEqual(out[1].sources, ['classifier', 'retrieval']);
  assert.equal(out[1].picked, true);
  assert.equal(out.filter((c) => c.picked).length, 1);
});

test('keeps only allowed intents, but always lists the pick when allowed', () => {
  const out = buildCandidates({
    classification: { intent: 'help_menu', confidence: null },
    retrieval: { promoted: [{ intent: 'retired_intent', score: 0.99 }] },
    allowed: ['help_menu', 'order_create'],
  });
  assert.deepEqual(out, [{ intent: 'help_menu', score: 0, sources: ['classifier'], picked: true }]);
});

test('caps the list and clamps scores to 0..1', () => {
  const promoted = Array.from({ length: 9 }, (_, i) => ({ intent: `i${i}`, score: 1.5 - i * 0.1 }));
  const out = buildCandidates({ retrieval: { promoted }, limit: 5 });
  assert.equal(out.length, 5);
  assert.ok(out.every((c) => c.score <= 1 && c.score >= 0));
});
