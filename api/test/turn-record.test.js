// Turn record module: reading stored records of every past shape (no database).
import test from 'node:test';
import assert from 'node:assert/strict';
import { turnFacts, ratingOf, upgradeRecord, isCustomerChannel, turnSqlFor } from '../src/turns/turnRecord.js';

test('a Rating reads the same whichever way it was stored', () => {
  assert.equal(ratingOf({ feedback: 'up' }), 'good');
  assert.equal(ratingOf({ feedback: { feedback: 'dislike' } }), 'bad');
  assert.equal(ratingOf({ feedback: 'correction' }), 'correction');
  assert.equal(ratingOf({}), null);
  assert.equal(ratingOf(null), null);
});

test('records from before a field existed read in the current shape', () => {
  assert.deepEqual(upgradeRecord({ outcome: { awaiting: 'slots' }, tools: null }), { outcome: { awaiting: 'slot' }, tools: [], guards: [] });
  const facts = turnFacts({ feedback: 'up' });
  assert.equal(facts.hasRecord, false);
  assert.deepEqual(facts.tools, []);
  assert.equal(facts.wrotePos, false);
  assert.deepEqual(facts.alternatives, []);
  assert.equal(facts.rating, 'good');
});

test('turnFacts gives callers the record without its JSON layout', () => {
  const facts = turnFacts({
    trace_id: 'tr1',
    loop: { channel: 'sms', mode: 'strict', route: { intent: 'order', scope: 'sales' }, tools: [{ tool: 'order_create', ok: true, write: true }] },
    analysis: { session: { before: { current_intent: 'greet' } }, compose: { trace: { system: 's' }, awaiting: 'confirmation' } },
    superseded_by: 'm2',
  });
  assert.equal(facts.channel, 'sms');
  assert.equal(facts.answerMode, 'strict');
  assert.equal(facts.intent, 'order');
  assert.equal(facts.wrotePos, true);
  assert.equal(facts.superseded, true);
  assert.deepEqual(facts.sessionBefore, { current_intent: 'greet' });
  assert.equal(facts.compose.awaiting, 'confirmation');
  assert.equal(facts.traceId, 'tr1');
});

test('customer Channels', () => {
  for (const c of ['sms', 'chat', 'studio', null]) assert.equal(isCustomerChannel(c), true, c);
  for (const c of ['playground', 'simulation', 'eval']) assert.equal(isCustomerChannel(c), false, c);
  assert.match(turnSqlFor('x').counted, /x\.meta->'loop'->>'channel'/);
});
