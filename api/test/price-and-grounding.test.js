// Price questions reach the catalog intent, invented phone numbers never reach a tool,
// and the session's dialect follows the customer. No database needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priceQuestionIntent } from '../src/langchain/classify.js';
import { groundSlotUpdates, promptSafeExample, renderSlotDefinition, missingRequiredSlots } from '../src/langchain/slotTools.js';
import { sessionDialect } from '../src/langchain/loopRecord.js';
import { composeTurn } from '../src/langchain/compose.js';
import { groundCheck } from '../src/ai/guards/grounding.js';

test('Strict composition uses approved facts or tool output without generating prose', async () => {
  const input = {
    userText: 'When do you deliver?',
    intent: { name: 'delivery_information' },
    action: 'respond',
    mergedSlots: {},
    overrides: { strictGrounding: true },
    generate: async () => assert.fail('Strict composition must not call the model'),
  };
  const fact = 'We deliver on weekdays.';
  const grounded = await composeTurn({ ...input, knowledge: [{ text: fact }] });
  assert.equal(grounded.reply, fact);
  assert.equal(grounded.trace.model, null);
  const tool = await composeTurn({ ...input, toolResult: { ok: true, message: 'Delivery is available tomorrow.' } });
  assert.equal(tool.reply, 'Delivery is available tomorrow.');
  const fallback = await composeTurn(input);
  assert.equal(fallback.stage, 'fallback');
  assert.equal(fallback.trace.error, 'strict_no_verified_reply');
});

const allowed = ['product_information', 'account_summary', 'account_outstanding', 'account_container_status', 'order_create', 'alayon_fallback'];

test('price question: "magkano po isang galon" leaves the account intents for the catalog', () => {
  assert.equal(priceQuestionIntent('magkano po isang galon', allowed, {}, 'account_summary', 'account'), 'product_information');
  assert.equal(priceQuestionIntent('Magkano po isang galon?', allowed, {}, 'account_container_status', 'containers'), 'product_information');
  assert.equal(priceQuestionIntent('how much is a 5 gallon refill', allowed, {}, 'alayon_fallback', 'general'), 'product_information');
  assert.equal(priceQuestionIntent('presyo ng slim container?', allowed, {}, null, null), 'product_information');
});

test('price question: questions about the customer\'s own balance stay where the model put them', () => {
  assert.equal(priceQuestionIntent('Magkano na po ang utang ko?', allowed, {}, 'account_summary', 'account'), null);
  assert.equal(priceQuestionIntent('how much do I owe', allowed, {}, 'account_outstanding', 'account'), null);
  assert.equal(priceQuestionIntent('magkano po ang balance ko', allowed, {}, 'account_outstanding', 'account'), null);
});

test('price question: no override mid-flow, inside an order, when already right, or when not allowed', () => {
  assert.equal(priceQuestionIntent('magkano po', allowed, { awaiting: 'quantity' }, 'order_create', 'orders'), null);
  assert.equal(priceQuestionIntent('magkano lahat?', allowed, {}, 'order_create', 'orders'), null);
  assert.equal(priceQuestionIntent('magkano po isang galon', allowed, {}, 'product_information', 'catalog'), null);
  assert.equal(priceQuestionIntent('magkano po isang galon', ['account_summary'], {}, 'account_summary', 'account'), null);
  assert.equal(priceQuestionIntent('ilan pa po ang galon namin', allowed, {}, 'account_container_status', 'containers'), null);
});

test('grounding: a phone number the customer never gave is dropped', () => {
  const r = groundSlotUpdates({ contact_number: '09171234567', quantity: 2 }, { userText: 'magkano po isang galon', slots: {} });
  assert.deepEqual(r.values, { quantity: 2 });
  assert.deepEqual(r.rejected, [{ name: 'contact_number', reason: 'not_grounded' }]);
});

test('grounding: a phone number in the message, slots or known data is kept, whatever its format', () => {
  const said = groundSlotUpdates({ contact_number: '09175550548' }, { userText: 'ito po number ko +63 917 555 0548' });
  assert.deepEqual(said.values, { contact_number: '09175550548' });
  const stored = groundSlotUpdates({ contact_number: '09175550548' }, { userText: 'oo', slots: { phone: '9175550548' } });
  assert.deepEqual(stored.values, { contact_number: '09175550548' });
  const known = groundSlotUpdates({ contact_number: '09175550548' }, { userText: 'balance ko po', evidence: [{ phone: '0917-555-0548' }, null] });
  assert.deepEqual(known.values, { contact_number: '09175550548' });
});

test('grounding: ids and emails must be seen; dates, counts and words pass through', () => {
  const r = groundSlotUpdates(
    { order_ref: 'RF-20261205-0003', email: 'ana@example.com', delivery_date: '2026-12-09', product: 'slim', quantity: '3' },
    { userText: 'cancel ko po yung order bukas, 3 slim' },
  );
  assert.deepEqual(r.values, { delivery_date: '2026-12-09', product: 'slim', quantity: '3' });
  assert.deepEqual(r.rejected.map((x) => x.name).sort(), ['email', 'order_ref']);
  const seen = groundSlotUpdates({ order_ref: 'RF-20261205-0003' }, { userText: 'yung RF-20261205-0003 po' });
  assert.deepEqual(seen.values, { order_ref: 'RF-20261205-0003' });
});

test('prompt examples: realistic phone numbers are masked before a model sees them', () => {
  const slot = { name: 'contact_number', type: 'string', required: true, example: '09171234567', prompt: 'What number?' };
  assert.equal(promptSafeExample(slot), '0917XXXXXXX');
  assert.equal(promptSafeExample({ example: 'slim' }), 'slim');
  assert.equal(promptSafeExample({}), null);
  assert.ok(!renderSlotDefinition(slot).includes('09171234567'));
  assert.ok(renderSlotDefinition(slot).includes('example=0917XXXXXXX'));
  const missing = missingRequiredSlots({ slot_schema: [slot] }, {});
  assert.equal(missing[0].example, '0917XXXXXXX');
});

test('session dialect follows the customer and keeps the last one on number-only messages', () => {
  assert.equal(sessionDialect('magkano po isang galon', 'english'), 'tagalog');
  assert.equal(sessionDialect('pwede po ba mag order of 2 gallons for tomorrow please', 'english'), 'taglish');
  assert.equal(sessionDialect('how much is the delivery', 'tagalog'), 'english');
  assert.equal(sessionDialect('09171234567', 'taglish'), 'taglish');
  assert.equal(sessionDialect('', null), 'english');
});

test('a peso amount glued to its sign is a claim; 1,200.00 and 1200 are the same amount', () => {
  assert.deepEqual(groundCheck('ang presyo ng refill para sa slim ay P50', { slots: {}, contextBlock: '{}' }).unverified, ['50']);
  assert.equal(groundCheck('Refill is PHP 1,200.00 only', { slots: {}, contextBlock: '"price":1200' }).ok, true);
  assert.equal(groundCheck('Total ₱70.00 for 2 galon', { slots: { quantity: 2 }, contextBlock: '"total":"70.00"' }).ok, true);
});

test('price question: a product price question the model sent to an order intent goes to the catalog', () => {
  assert.equal(priceQuestionIntent('Magkano po ang refill ng slim na galon?', allowed, {}, 'order_create', 'orders'), 'product_information');
  assert.equal(priceQuestionIntent('Pila ang refill sa slim?', allowed, {}, 'order_create', 'orders'), 'product_information');
  // Ordering words keep it in the order: "2 galon po, magkano?" is about this order.
  assert.equal(priceQuestionIntent('Pa-order po 2 galon slim, magkano lahat?', allowed, {}, 'order_create', 'orders'), null);
});
