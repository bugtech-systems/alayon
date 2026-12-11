// Only a change to POS data waits for the customer's yes (pipeline/clarify.js). An intent whose
// tools only read answers at once even when it is set to confirm; a write tool, or a procedure
// stopping at a confirm step, still asks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { clarify } from '../src/langchain/pipeline/clarify.js';

const intent = (extra) => ({ name: 'x', scope: 'general', slot_schema: [], next_intents: [], metadata: {}, confirmation_required: true, ...extra });
const run = async (row, cls = {}, more = {}) => {
  const state = {
    overrides: {}, trace: { stages: {} }, resolvedIntentRow: row, pendingDecision: null,
    cls: { action: 'confirm', toolArgs: {}, missingToolArgs: [], ...cls }, ...more,
  };
  await clarify(state);
  return state;
};

test('an intent whose tool only reads does not ask for a yes first', async () => {
  const s = await run(intent({ tool_name: 'product_informations' }), { toolName: 'product_informations' });
  assert.equal(s.needsConfirmation, false);
  assert.equal(s.awaitingConfirmation, false);
  assert.equal(s.effectiveAction, 'proceed');
  assert.ok(s.allowedToolNames.has('product_informations'), 'the lookup runs this turn');
});

test('a write tool still waits for the customer', async () => {
  const s = await run(intent({ tool_name: 'order_create', confirmation_required: false }), { toolName: 'order_create', action: 'proceed' });
  assert.equal(s.needsConfirmation, true);
  assert.equal(s.effectiveAction, 'confirm');
});

test('a procedure stopping at a confirm step still asks, even with read tools', async () => {
  const s = await run(intent({ tool_name: 'product_informations' }), { toolName: 'product_informations', procedureConfirm: true });
  assert.equal(s.effectiveAction, 'confirm');
});

test('an intent with no tools keeps its own confirmation setting', async () => {
  const s = await run(intent({ tool_name: null }), { action: 'proceed' });
  assert.equal(s.needsConfirmation, true);
});
