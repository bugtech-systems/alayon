// Session context (src/langchain/turnContext.js): how a turn advances it, how a rewound
// or reset session prunes it, and what the classifier and composer are shown.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  emptyAccum, advanceAccum, pruneAccum, buildTurnContext, summarizeData,
  classifierContextLines, composerContextSections, MAX_INTENT_FRAMES,
} from '../src/langchain/turnContext.js';

const T0 = 1_700_000_000_000;
const orderIntent = { name: 'order_create', slot_schema: [{ name: 'quantity', type: 'number' }, { name: 'size' }, { name: 'notes', required: false }] };

function twoTurns() {
  let a = advanceAccum(emptyAccum(), {
    turn: 1, intent: 'balance_inquiry', at: T0,
    slotsBefore: {}, slotsAfter: { phone: '9171234567' }, extracted: {},
    outcome: 'respond',
    toolRuns: [{ tool: 'account.balance', ok: true, result: { data: { balance: 120, currency: 'PHP' } } }],
    ttlFor: () => 60,
  });
  a = advanceAccum(a, {
    turn: 2, intent: 'order_create', at: T0 + 5_000,
    slotsBefore: { phone: '9171234567' }, slotsAfter: { phone: '9171234567', quantity: 2 },
    extracted: { quantity: 2 }, missing: [{ name: 'size' }], outcome: 'awaiting slot',
    toolRuns: [{ tool: 'water.order.create', ok: true, write: true, result: { data: { order_id: 'RF-1' } } }],
  });
  return a;
}

test('a turn records slot sources, a change log, an intent frame and tool results', () => {
  const a = twoTurns();
  assert.equal(a.turn, 2);
  assert.deepEqual(a.slots.phone, { source: 'system', turn: 1, intent: 'balance_inquiry', at: T0 });
  assert.equal(a.slots.quantity.source, 'customer');
  assert.deepEqual(a.slot_log.map((e) => [e.turn, e.slot, e.op]), [[1, 'phone', 'set'], [2, 'quantity', 'set']]);
  assert.deepEqual(a.intents.map((f) => [f.intent, f.missing]), [['balance_inquiry', []], ['order_create', ['size']]]);
  assert.deepEqual(a.intents[1].extracted, { quantity: 2 });
  assert.equal(a.tools[0].summary, 'balance=120; currency=PHP');
  assert.equal(a.tools[0].fresh_until, T0 + 60_000);
  assert.equal(a.tools[1].fresh_until, null, 'a write result never goes stale');
});

test('a changed and a cleared slot are logged with their old values', () => {
  const a = advanceAccum(twoTurns(), {
    turn: 3, intent: 'order_create', slotsBefore: { phone: '9171234567', quantity: 2 },
    slotsAfter: { phone: '9171234567', quantity: 3 }, extracted: { quantity: 3 },
  });
  const b = advanceAccum(a, { turn: 4, intent: 'order_create', slotsBefore: { phone: '9171234567', quantity: 3 }, slotsAfter: { phone: '9171234567' } });
  assert.deepEqual(b.slot_log.slice(-2).map((e) => [e.op, e.from, e.to]), [['changed', 2, 3], ['cleared', 3, null]]);
  assert.equal(b.slots.quantity, undefined);
});

test('a value the context never saw being set is marked unknown, without a turn', () => {
  const a = advanceAccum(emptyAccum(), { turn: 7, intent: 'order_create', slotsBefore: { size: 'slim' }, slotsAfter: { size: 'slim' } });
  assert.deepEqual(a.slots.size, { source: 'unknown', turn: null, intent: null, at: null });
  assert.deepEqual(a.slot_log, []);
  assert.deepEqual(pruneAccum(a, 0, { size: 'slim' }).slots.size.source, 'unknown', 'kept across a reset only while the value is there');
});

test('intent frames keep only the latest five', () => {
  let a = emptyAccum();
  for (let n = 1; n <= MAX_INTENT_FRAMES + 3; n += 1) a = advanceAccum(a, { turn: n, intent: `i${n}` });
  assert.deepEqual(a.intents.map((f) => f.intent), ['i4', 'i5', 'i6', 'i7', 'i8']);
});

test('pruning drops entries from rewound turns and sources of slots that are gone', () => {
  const a = pruneAccum(twoTurns(), 1, { phone: '9171234567' });
  assert.equal(a.turn, 1);
  assert.deepEqual(Object.keys(a.slots), ['phone']);
  assert.deepEqual(a.intents.map((f) => f.turn), [1]);
  assert.deepEqual(a.tools.map((r) => r.tool), ['account.balance']);
  assert.deepEqual(pruneAccum(twoTurns(), 0, {}), emptyAccum(), 'a reset session starts empty');
  assert.deepEqual(pruneAccum({ v: 99 }, 3, {}), emptyAccum(), 'an unknown version is ignored');
  assert.deepEqual(pruneAccum('junk', 3, {}), emptyAccum());
});

test('the turn context shows required, filled and missing slots, newest frames first, and stale reads', () => {
  const session = { id: 's1', turn_count: 2, slots: { phone: '9171234567', quantity: 2 }, awaiting: 'slot',
    flow_state: { turn_context: [{ role: 'user', text: 'pa-order 2', intent: 'order_create' }] } };
  const ctx = buildTurnContext({ session, accum: twoTurns(), intentRow: orderIntent, userText: 'slim po', now: T0 + 120_000 });
  assert.equal(ctx.session.turn, 3);
  assert.deepEqual(ctx.intents.current.filled, ['quantity']);
  assert.deepEqual(ctx.intents.current.missing, ['size'], 'an optional slot is never missing');
  assert.deepEqual(ctx.intents.recent.map((f) => f.turn), [2, 1]);
  assert.deepEqual(ctx.tool_results.map((r) => [r.tool, r.stale]), [['water.order.create', false], ['account.balance', true]]);
  assert.deepEqual(ctx.slots.values.find((v) => v.name === 'quantity'), { name: 'quantity', value: 2, source: 'customer', turn: 2, intent: 'order_create', at: T0 + 5_000 });
  assert.deepEqual(ctx.awaiting, { kind: 'slot', detail: null });
  assert.equal(ctx.history.recent.length, 1);
});

test('classifier and composer get recent intents with their slots and earlier tool results', () => {
  const session = { id: 's1', turn_count: 2, slots: {} };
  const ctx = buildTurnContext({ session, accum: twoTurns(), now: T0 + 120_000 });
  const lines = classifierContextLines(ctx);
  assert.ok(lines.includes('- turn 2 order_create (awaiting slot) extracted: quantity=2 missing: size'));
  assert.ok(lines.includes('- turn 1 account.balance: balance=120; currency=PHP [stale]'));
  const sections = composerContextSections(ctx).join('\n');
  assert.match(sections, /# EARLIER IN THIS CONVERSATION/);
  assert.match(sections, /turn 2: order_create · customer gave quantity=2 · still missing size/);
  assert.match(sections, /# EARLIER TOOL RESULTS/);
  assert.deepEqual(classifierContextLines(buildTurnContext({ session: { id: 'new' } })), [], 'a new session adds nothing');
});

test('summarizeData keeps prompts short', () => {
  assert.equal(summarizeData({ a: 1, b: null, list: [1, 2], obj: { x: 1, y: 2 } }), 'a=1; list=2 items; obj={x,y}');
  assert.equal(summarizeData([1, 2, 3]), '3 rows');
  assert.equal(summarizeData(null), '');
});
