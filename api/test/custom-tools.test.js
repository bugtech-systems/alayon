// Custom tool connectors (tools/custom.js): config parsing and argument coercion. No DB, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { coerceArg, configuredConnectors } from '../src/tools/custom.js';

test('a malformed CUSTOM_TOOL_CONNECTORS disables custom tools instead of throwing', () => {
  const before = process.env.CUSTOM_TOOL_CONNECTORS;
  try {
    for (const bad of ['{not json', '[1,2]', 'null', '42']) {
      process.env.CUSTOM_TOOL_CONNECTORS = bad;
      assert.deepEqual(configuredConnectors(), [], `value ${bad}`);
    }
  } finally {
    if (before === undefined) delete process.env.CUSTOM_TOOL_CONNECTORS; else process.env.CUSTOM_TOOL_CONNECTORS = before;
  }
});

test('model arguments are coerced to the declared type', () => {
  assert.equal(coerceArg('number', '2'), 2);
  assert.equal(coerceArg('number', 3.5), 3.5);
  assert.equal(coerceArg('number', 'two'), undefined);
  assert.equal(coerceArg('number', ''), undefined);
  assert.equal(coerceArg('boolean', 'true'), true);
  assert.equal(coerceArg('boolean', false), false);
  assert.equal(coerceArg('boolean', 'maybe'), undefined);
  assert.equal(coerceArg('string', 'Cheese Sticks'), 'Cheese Sticks');
  assert.equal(coerceArg('string', 7), '7');
  assert.equal(coerceArg('string', 'x'.repeat(2001)), undefined);
  assert.equal(coerceArg('string', { a: 1 }), undefined);
  assert.equal(coerceArg('object', 'x'), undefined);
  assert.equal(coerceArg('string', null), undefined);
});
