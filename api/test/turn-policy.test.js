// Turn policy (api/src/langchain/turnPolicy.js): what one Turn may do, from Learning mode,
// Answer mode and the Channel, as one table.
import test from 'node:test';
import assert from 'node:assert/strict';
import { turnPolicy, expandAiMode, AI_MODES } from '../src/langchain/turnPolicy.js';
import { computeAllowedIntents } from '../src/langchain/flowRouter.js';
import { usableIntent } from '../src/langchain/pipeline/support.js';
import { MODES as SIMULATE_MODES } from '../src/evals/simulate.js';

const LIVE = ['active'];
const LIVE_AND_DRAFTS = ['active', 'draft'];

// channel, learning, overrides → expected fields
const TABLE = [
  ['sms', 'off', {}, { intentStatuses: LIVE, mayPropose: true, draftProposals: false, learningTools: false, holdReply: false, tryDrafts: false, label: 'open' }],
  ['sms', 'guided', {}, { intentStatuses: LIVE, draftProposals: true, holdReply: true, label: 'guided' }],
  ['sms', 'free', {}, { intentStatuses: LIVE, learningTools: true, holdReply: false, tryDrafts: false, label: 'training' }],
  ['chat', 'guided', {}, { intentStatuses: LIVE, holdReply: false }],
  ['studio', 'free', { strict_grounding: true }, { intentStatuses: LIVE, grounding: 'strict', label: 'strict' }],
  ['playground', 'off', {}, { test: true, intentStatuses: LIVE, tryDrafts: false }],
  ['playground', 'guided', {}, { test: true, intentStatuses: LIVE_AND_DRAFTS, tryDrafts: false, holdReply: false }],
  ['playground', 'free', {}, { intentStatuses: LIVE_AND_DRAFTS, tryDrafts: true, learningTools: true }],
  ['playground', 'off', { force_intent: 'price_check' }, { intentStatuses: LIVE_AND_DRAFTS }],
  ['simulation', 'free', { observe_learning: false }, { intentStatuses: LIVE_AND_DRAFTS, mayPropose: false, draftProposals: false }],
  ['playground', 'free', { skip_tools: true }, { learningTools: false }],
  ['eval', 'free', {}, { learning: 'off', intentStatuses: LIVE, mayPropose: false, learningTools: false, tryDrafts: false }],
];

for (const [channel, learning, overrides, want] of TABLE) {
  test(`policy: ${channel} · ${learning} · ${JSON.stringify(overrides)}`, () => {
    const got = turnPolicy({ channel, learning, overrides });
    for (const [k, v] of Object.entries(want)) assert.deepEqual(got[k], v, k);
  });
}

test('an unknown Learning mode is Off', () => {
  assert.equal(turnPolicy({ channel: 'sms', learning: 'wild' }).learning, 'off');
});

test('an AI mode expands under the explicit overrides', () => {
  assert.deepEqual(expandAiMode({ ai_mode: 'strict' }), { ...AI_MODES.strict, ai_mode: 'strict' });
  assert.equal(expandAiMode({ ai_mode: 'training', temperature: 0.2 }).temperature, 0.2);
  assert.deepEqual(expandAiMode({ train_mode: 'off' }), { train_mode: 'off' });
});

test('Simulate uses the Playground AI modes, without recording Proposals', () => {
  assert.deepEqual(Object.keys(SIMULATE_MODES).sort(), Object.keys(AI_MODES).sort());
  for (const [k, v] of Object.entries(SIMULATE_MODES)) {
    assert.equal(v.observe_learning, false);
    assert.equal(v.train_mode, AI_MODES[k].train_mode);
  }
});

test('a loaded draft Intent routes; a retired one never does', () => {
  const draft = { name: 'new_thing', status: 'draft', is_active: false, scope: 'general', next_intents: [] };
  const retired = { name: 'old_thing', status: 'retired', is_active: false, scope: 'general', next_intents: [] };
  assert.equal(usableIntent(draft), true);
  assert.equal(usableIntent(retired), false);
  assert.equal(usableIntent({ name: 'legacy', is_active: true }), true);
  const allowed = computeAllowedIntents({ currentIntent: null, flowMode: 'open', scope: 'general', isEntry: true, allIntents: [draft, retired] });
  const names = allowed.allowed.map((i) => i.name);
  assert.ok(names.includes('new_thing'));
  assert.ok(!names.includes('old_thing'));
});
