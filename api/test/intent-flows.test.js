// Intent flow tracing for Reports (routes/loopReports.js intentFlows). No DB.
import test from 'node:test';
import assert from 'node:assert/strict';
import { intentFlows } from '../src/routes/loopReports.js';

const t = (session_id, intent, stage = 'respond', awaiting = null) => ({ session_id, intent, stage, awaiting });

test('repeated intents are one step; paths, links, entries and exits are counted', () => {
  const out = intentFlows([
    t('a', 'greeting'), t('a', 'order', 'clarify', 'slot'), t('a', 'order', 'clarify', 'slot'), t('a', 'order', 'confirm', 'confirmation'),
    t('b', 'greeting'), t('b', 'order', 'respond'),
    t('c', 'price', 'fallback'),
  ]);
  assert.equal(out.sessions, 3);
  const top = out.paths[0];
  assert.deepEqual(top.path, ['greeting', 'order']);
  assert.equal(top.sessions, 2);
  assert.deepEqual(top.ended, { answered: 1, asked: 1, fallback: 0 });
  assert.equal(top.avg_turns, 3);
  assert.deepEqual(out.entries[0], { intent: 'greeting', sessions: 2 });
  assert.ok(out.links.some((l) => l.from === '0:greeting' && l.to === '1:order' && l.sessions === 2));
  assert.ok(out.links.some((l) => l.from === '0:price' && l.to === 'end:fallback'));
  assert.ok(out.exits.some((e) => e.intent === 'price' && e.outcome === 'fallback'));
});

test('pipeline stage outcomes read as short labels', async () => {
  const { stageOutcomeLabel } = await import('../src/routes/loopReports.js');
  assert.equal(stageOutcomeLabel('context', { flow: 'open', intent: null, context: 'empty', pending: null }), 'open flow');
  assert.equal(stageOutcomeLabel('understand', { action: 'respond', intent: 'x', confidence: 0 }), 'respond, no confidence');
  assert.equal(stageOutcomeLabel('plan', { reason: 'prompt_injection_deflection' }), 'prompt injection deflection');
  assert.equal(stageOutcomeLabel('clarify', { action: 'confirm', confirm: true, tools: [] }), 'asked to confirm');
  assert.equal(stageOutcomeLabel('process', { tools: [] }), 'no tools');
  assert.equal(stageOutcomeLabel('respond', { stage: 'ask', awaiting: 'slot', template: false }), 'ask, waiting for slot');
  assert.equal(stageOutcomeLabel('guard', { found: 0, dropped: 0, templated: false }), 'reply kept');
  assert.equal(stageOutcomeLabel('next', { next_intent: null }), 'no next intent');
  assert.equal(stageOutcomeLabel('respond', null), 'done');
});
