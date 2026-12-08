import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRagDocument, buildRagPrefix } from '../src/langchain/retrieve.js';
import { composeTurn } from '../src/langchain/compose.js';
import { normalizeRuntimeSettings } from '../src/langchain/runtimeSettings.js';
import { computeAllowedIntents, resolveTurnFlowMode } from '../src/langchain/flowRouter.js';
import { runIntentToolSequence } from '../src/langchain/intentConfig.js';
import { register, unregister } from '../src/tools/index.js';
import {
  sanitizeSlotUpdates,
  mapIntentToolArguments,
  missingToolArguments,
} from '../src/langchain/slotTools.js';

test('RAG documents carry the full turn prefix', () => {
  const prefix = buildRagPrefix({
    scope: 'water',
    prevIntent: 'water_order_start',
    currentIntent: 'water_order_details',
    nextIntent: 'water_order_confirm',
    kind: 'promoted',
    slots: { quantity: 2 },
  });
  const document = buildRagDocument({
    scope: 'water',
    prevIntent: 'water_order_start',
    currentIntent: 'water_order_details',
    nextIntent: 'water_order_confirm',
    kind: 'example',
    userText: 'How much is two containers?',
  });

  assert.match(prefix, /scope=water/);
  assert.match(prefix, /v=rag\.v6/);
  assert.match(prefix, /prev=water_order_start/);
  assert.match(prefix, /curr=water_order_details/);
  assert.match(prefix, /next=water_order_confirm/);
  assert.match(prefix, /kind=promoted/);
  // The embedded document holds only the conversation text; routing metadata
  // lives in the prefix (rag_prefix) so it does not skew similarity.
  assert.match(document, /^Customer: How much is two containers\?$/);
  assert.doesNotMatch(document, /scope:|prev:|curr:|next:/);
});

test('settings normalize pasted snake_case defaults for every stage', () => {
  const settings = normalizeRuntimeSettings({
    default_model: 'alayon-v1',
    classify_model: 'alayon-classify-default',
    compose_model: 'alayon-compose-default',
    embed_model: 'nomic-embed-text',
    confidence_threshold: '0.35',
    rag_neighbors: 30,
    rag_examples: 4,
    rag_min_score: '0.3',
    temperature: '0.15',
  }, {});
  assert.equal(settings.classifyModel, 'alayon-classify-default');
  assert.equal(settings.composeModel, 'alayon-compose-default');
  assert.equal(settings.embedModel, 'nomic-embed-text');
  assert.equal(settings.confidenceThreshold, 0.35);
  assert.equal(settings.ragNeighbors, 30);
  assert.equal(settings.ragExamples, 4);
});

test('strict flow allows only the current intent and its immediate transitions', () => {
  const rows = [
    { name: 'order_start', scope: 'water', flow_mode: 'strict', next_intents: ['order_details'] },
    { name: 'order_details', scope: 'water', next_intents: ['order_confirm'] },
    { name: 'order_confirm', scope: 'water' },
    { name: 'account_check', scope: 'account' },
  ];
  const result = computeAllowedIntents({
    currentIntent: rows[0],
    flowMode: 'strict',
    scope: 'water',
    allIntents: rows,
  });
  assert.deepEqual(result.allowed.map((row) => row.name), ['order_start', 'order_details']);
});

test('Strict Studio follow-ups use configured transitions and reopen the catalog after completion', () => {
  const currentIntent = { name: 'order_start', scope: 'water', flow_mode: 'open', next_intents: ['order_create'] };
  const allIntents = [currentIntent, { name: 'order_create', scope: 'water' }, { name: 'order_cancel', scope: 'water' }];
  const flowMode = resolveTurnFlowMode({ currentIntent, nothingPending: false, strictGrounding: true });
  assert.deepEqual(computeAllowedIntents({ currentIntent, flowMode, scope: 'water', allIntents, ragIntentHints: ['order_cancel'] })
    .allowed.map(({ name }) => name), ['order_start', 'order_create']);
  assert.equal(resolveTurnFlowMode({ currentIntent, nothingPending: true, strictGrounding: true }), 'open');
});

test('guided flow allows only explicitly declared cross-scope transitions', () => {
  const rows = [
    { name: 'product_information', scope: 'catalog', flow_mode: 'guided', next_intents: ['order_start'] },
    { name: 'order_start', scope: 'orders', next_intents: [] },
    { name: 'account_summary', scope: 'account', next_intents: [] },
  ];
  const result = computeAllowedIntents({
    currentIntent: rows[0],
    flowMode: 'guided',
    scope: 'catalog',
    allIntents: rows,
  });
  assert.deepEqual(result.allowed.map((row) => row.name), ['product_information', 'order_start']);
  assert.equal(result.allowed.some((row) => row.name === 'account_summary'), false);
});

test('slot contract validates values and maps intent slots to tool arguments', () => {
  const intent = {
    slot_schema: [
      { name: 'quantity', type: 'integer', required: true, description: 'Number of containers' },
      { name: 'address', type: 'string', required: true, description: 'Delivery address' },
    ],
    tool_payload_map: { quantity: 'quantity', delivery_address: 'address' },
  };
  const extracted = sanitizeSlotUpdates(intent, { quantity: '3', address: 'Unit 4' });
  assert.deepEqual(extracted.values, { quantity: 3, address: 'Unit 4' });
  const args = mapIntentToolArguments(intent, {}, extracted.values);
  assert.deepEqual(args, { quantity: 3, delivery_address: 'Unit 4' });
  assert.deepEqual(missingToolArguments(intent, { requires: ['quantity', 'delivery_address'] }, args, extracted.values), []);
});

test('configured tool sequences chain results and require approval before writes', async () => {
  const read = 'test.sequence.lookup';
  const write = 'test.sequence.write';
  const calls = [];
  register({ name: read, handler: async () => ({ ok: true, data: { reference: 'sample-order' } }) });
  register({ name: write, mutating: true, handler: async ({ args }) => {
    calls.push(args.reference);
    return { ok: true };
  } });
  const intent = { metadata: { tool_sequence: [
    { tool: read, as: 'lookup' },
    { tool: write, args: { reference: '$steps.lookup.data.reference' } },
  ] } };
  try {
    const blocked = await runIntentToolSequence({ intent });
    assert.equal(blocked.stopped, true);
    assert.equal(blocked.toolRuns.at(-1).error, 'confirmation_required');
    assert.deepEqual(calls, []);
    const allowed = await runIntentToolSequence({ intent, writesApproved: true });
    assert.equal(allowed.stopped, false);
    assert.deepEqual(calls, ['sample-order']);
    register({ name: read, handler: async () => ({ ok: false, message: 'lookup failed' }) });
    const failed = await runIntentToolSequence({ intent, writesApproved: true });
    assert.equal(failed.stopped, true);
    assert.equal(failed.toolRuns.length, 1);
    assert.deepEqual(calls, ['sample-order']);
  } finally {
    unregister(read);
    unregister(write);
  }
});

test('composer uses a grounded tool result and exposes prompt trace', async () => {
  const result = await composeTurn({
    userText: 'How much is my refill?',
    intent: { name: 'water_price', scope: 'water', slot_schema: [] },
    session: { dialect: 'english', slots: {}, recent_replies: [] },
    mergedSlots: {},
    missingSlots: [],
    slotSchema: [],
    action: 'respond',
    toolResult: {
      ok: true,
      tool: 'water.get_price',
      data: { price: 25, currency: 'PHP' },
    },
    promoted: [],
    knowledge: [],
    examples: [],
    recentReplies: [],
    generate: async ({ system, prompt }) => {
      assert.match(system, /Never invent prices/);
      assert.match(prompt, /TOOL RESULT/);
      return { text: 'The verified refill price is PHP 25.' };
    },
  });

  assert.equal(result.reply, 'The verified refill price is PHP 25.');
  assert.equal(result.trace.prompt_version, 'compose.v10');
  assert.match(result.trace.system, /Never invent prices/);
  assert.match(result.trace.user_payload, /TOOL RESULT/);
});
