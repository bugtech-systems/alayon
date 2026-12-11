// Regression tests for the Phase 0 fixes from the 2026-12-12 architecture review.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openLedger } from '../src/session/slots.js';

const hydrateContactSlots = (slots, session, contactNumber, customer) => openLedger({ slots }, { session, contactNumber, customer }).hydrate().view();
import { staffOverrides } from '../src/auth/middleware.js';
import { turnModeLabel } from '../src/langchain/loopRecord.js';

const customer = {
  id: 'cus_1', first_name: 'Ana', last_name: 'Cruz', phone: '+639171234567', email: 'ana@example.test',
  note: 'VIP', status: 'active', is_subscribed: 1, metadata: { a: 1 }, created_at: 1, updated_at: 2, deleted_at: null,
};

test('hydrating slots never overwrites a value the customer gave', () => {
  const out = hydrateContactSlots({ first_name: 'Anna', phone: '09170000000' }, {}, null, customer);
  assert.equal(out.first_name, 'Anna');
  assert.equal(out.phone, '09170000000');
});

test('hydrating slots copies only contact fields, not the customer row', () => {
  const out = hydrateContactSlots({}, {}, null, customer);
  assert.equal(out.customer_id, 'cus_1');
  assert.equal(out.last_name, 'Cruz');
  assert.equal(out.email, 'ana@example.test');
  for (const k of ['id', 'note', 'status', 'metadata', 'created_at', 'updated_at', 'deleted_at']) {
    assert.ok(!(k in out), `${k} should not be a slot`);
  }
});

test('staff may pick Strict, Guided and whether a Turn raises Proposals', () => {
  assert.deepEqual(
    staffOverrides({ strict_grounding: true, train_mode: 'guided', observe_learning: false, model: 'x' }),
    { train_mode: 'guided', strict_grounding: true, observe_learning: false },
  );
  assert.deepEqual(staffOverrides({ strict_grounding: 'yes', train_mode: 'wild' }), {});
});

test('one mode label for a Turn: Strict wins, Guided stays Guided', () => {
  assert.equal(turnModeLabel({ strict_grounding: true, train_mode: 'free' }), 'strict');
  assert.equal(turnModeLabel({ train_mode: 'guided' }), 'guided');
  assert.equal(turnModeLabel({ train_mode: 'free' }), 'training');
  assert.equal(turnModeLabel({ train_mode: 'off' }), 'open');
  assert.equal(turnModeLabel({}), 'open');
});
