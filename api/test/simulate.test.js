// Review › Simulate: how replay messages are cleaned up and how a run is summarized
// (src/evals/simulate.js). Playing turns needs the database and lives in memory-db.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { scriptOf, summarizeSimulation, MAX_MESSAGES } from '../src/evals/simulate.js';

test('scriptOf keeps non-blank messages with their expected intents', () => {
  assert.deepEqual(scriptOf(['  Magkano po?  ', '', { text: 'Pa-order', expect_intent: ' order_start ' }, { text: '   ' }, null]), [
    { text: 'Magkano po?', expect_intent: null },
    { text: 'Pa-order', expect_intent: 'order_start' },
  ]);
  assert.deepEqual(scriptOf(undefined), []);
});

test('scriptOf caps a replay at MAX_MESSAGES', () => {
  const many = Array.from({ length: MAX_MESSAGES + 5 }, (_, i) => `message ${i}`);
  assert.equal(scriptOf(many).length, MAX_MESSAGES);
});

test('summarizeSimulation counts matches, fallbacks, questions and the median per mode', () => {
  const s = summarizeSimulation([
    { mode: 'open', status: 'done', turns: [
      { matched: true, stage: 'respond', ms: 100 },
      { matched: false, stage: 'fallback', ms: 300 },
      { matched: null, stage: 'ask', awaiting: 'slot', ms: 200 },
    ] },
    { mode: 'strict', status: 'error', turns: [] },
  ]);
  assert.equal(s.replays, 2);
  assert.deepEqual(s.by_mode.open, { replays: 1, turns: 3, checked: 2, matched: 1, fallbacks: 1, asked: 1, errors: 0, median_ms: 200 });
  assert.deepEqual(s.by_mode.strict, { replays: 1, turns: 0, checked: 0, matched: 0, fallbacks: 0, asked: 0, errors: 1, median_ms: null });
});
