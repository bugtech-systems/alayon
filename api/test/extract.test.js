// The Extract role: prompt, output parsing, and the checks every extracted value passes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildExtractPrompt, extractSlots, parseExtractOutput } from '../src/langchain/extract.js';

const intent = {
  name: 'order_create',
  description: 'Place an order',
  slot_schema: [
    { name: 'quantity', type: 'number', required: true },
    { name: 'item', type: 'string', required: true, values: ['slim', 'round'] },
    { name: 'phone', type: 'string' },
  ],
};

test('the prompt lists the intent slots, what is known, context and the message', () => {
  const prompt = buildExtractPrompt({ userText: ' 3 slim po ', intentRow: intent, slots: { phone: '09171112222', item: '' }, contextLines: ['RECENT_INTENTS: turn 1 price_check'] });
  assert.match(prompt, /^INTENT: order_create \(Place an order\)/);
  assert.match(prompt, /- quantity \[number; required\]/);
  assert.match(prompt, /KNOWN: phone=09171112222$/m);
  assert.match(prompt, /CONTEXT:\nRECENT_INTENTS: turn 1 price_check/);
  assert.match(prompt, /MESSAGE: 3 slim po$/);
});

test('output parsing keeps only an object of slot values', () => {
  assert.deepEqual(parseExtractOutput('{"slots":{"quantity":3,"item":"","x":null}}'), { quantity: 3 });
  assert.deepEqual(parseExtractOutput('Sure: {"slots":{"item":"slim"}} done'), { item: 'slim' });
  assert.deepEqual(parseExtractOutput('{"slots":[1,2]}'), {});
  assert.deepEqual(parseExtractOutput('not json'), {});
});

test('extracted values must be declared, valid and grounded', async () => {
  const calls = [];
  const generate = async (req) => { calls.push(req); return { text: JSON.stringify({ slots: { quantity: '3', item: 'slim', phone: '09998887777', color: 'blue' } }) }; };
  const r = await extractSlots({ userText: '3 slim po', intentRow: intent, modelRow: { name: 'x', model_name: 'extract-model' }, generate });
  assert.equal(calls[0].model, 'extract-model');
  assert.equal(calls[0].format, 'json');
  assert.equal(calls[0].temperature, 0);
  assert.equal(r.values.item, 'slim');
  assert.equal(Number(r.values.quantity), 3);
  assert.equal(r.values.phone, undefined, 'a phone number the customer never gave is dropped');
  assert.deepEqual(r.rejected.map((x) => x.name).sort(), ['color', 'phone']);
  assert.equal(r.trace.model, 'extract-model');
});

test('no slots or no model means no call', async () => {
  let called = false;
  const generate = async () => { called = true; return { text: '{}' }; };
  assert.equal((await extractSlots({ userText: 'hi', intentRow: { slot_schema: [] }, model: 'm', generate })).trace.skipped, 'no_slots');
  assert.equal((await extractSlots({ userText: 'hi', intentRow: intent, generate })).trace.skipped, 'no_model');
  assert.equal(called, false);
});

test('a failed call extracts nothing and records the error', async () => {
  const r = await extractSlots({ userText: '3 slim', intentRow: intent, model: 'm', generate: async () => { throw new Error('down'); } });
  assert.deepEqual(r.values, {});
  assert.equal(r.trace.error, 'down');
});
