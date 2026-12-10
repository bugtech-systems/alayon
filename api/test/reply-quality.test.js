// The final reply: it closes politely, never repeats itself, answers a slot the agent asked
// for, follows the procedure step it is on, uses tool outcomes, and learns from staff ratings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixedReply, isClosing } from '../src/langchain/pipeline/fixedReplies.js';
import { splitRequests } from '../src/langchain/clauses.js';
import { awaitedSlotAnswers } from '../src/langchain/sessionSlots.js';
import { isRepeat, replySimilarity } from '../src/langchain/repeatGuard.js';
import { renderProcedureProgress } from '../src/memory/prompt.js';
import { pickRated } from '../src/langchain/ratedReplies.js';
import { composeTurn } from '../src/langchain/compose.js';

test('a thanks or goodbye closes the conversation; a thanks with a question does not', () => {
  for (const t of ['Salamat po!', 'ok na po, thank you', 'wala na po salamat', 'Thanks, bye', 'Maraming salamat po sa tulong']) assert.equal(isClosing(t), true, t);
  for (const t of ['salamat po, magkano refill?', 'Sige po', 'Order po ng 2', 'thanks, can I order 3 slim?']) assert.equal(isClosing(t), false, t);
  const first = fixedReply({ userText: 'salamat po', closing: true });
  assert.equal(first.kind, 'closing');
  // A second thanks gets the other wording, not the same line again.
  const second = fixedReply({ userText: 'salamat po', closing: true, recentReplies: [first.reply] });
  assert.notEqual(second.reply, first.reply);
  assert.equal(second.repeat, undefined);
});

test('a lead-in that asks nothing stays with the request after it', () => {
  assert.deepEqual(splitRequests('Salamat po; magkano refill?'), ['Salamat po; magkano refill?']);
  assert.equal(splitRequests('Check kung subscribed ako and kung may utang pa ako').length, 2);
});

test('a short answer fills the slot the agent asked for, by type', () => {
  assert.deepEqual(awaitedSlotAnswers('3 po', [{ name: 'quantity', type: 'integer' }]), { quantity: 3 });
  assert.deepEqual(awaitedSlotAnswers('dalawang galon', [{ name: 'quantity', type: 'integer' }]), { quantity: 2 });
  assert.deepEqual(awaitedSlotAnswers('yung slim po', [{ name: 'size', type: 'enum', values: ['slim', 'round'] }]), { size: 'slim' });
  assert.deepEqual(awaitedSlotAnswers('bukas na lang', [{ name: 'schedule', type: 'string' }]), { schedule: 'bukas' });
  assert.deepEqual(awaitedSlotAnswers('Purok 3, Brgy Mabini', [{ name: 'address', type: 'string' }]), { address: 'Purok 3, Brgy Mabini' });
  // A question is not an answer, and free text fills only a single asked slot.
  assert.deepEqual(awaitedSlotAnswers('magkano po ba?', [{ name: 'address', type: 'string' }]), {});
  assert.deepEqual(awaitedSlotAnswers('Purok 3', [{ name: 'address', type: 'string' }, { name: 'landmark', type: 'string' }]), {});
});

test('near copies of a recent reply count as repeats', () => {
  assert.equal(isRepeat('Ilang galon po ang kailangan ninyo?', ['Ilang galon po ang kailangan ninyo?']), true);
  assert.equal(isRepeat('Ilang galon po ang kailangan ninyo ngayon?', ['Ilang galon po ang kailangan ninyo?']), true);
  assert.equal(isRepeat('Saan po namin ide-deliver?', ['Ilang galon po ang kailangan ninyo?']), false);
  assert.ok(replySimilarity('a b c', 'a b c') === 1);
});

test('procedure progress marks steps done and names the one to do now', () => {
  const proc = { id: 'p1', intent: 'order_create', version: 1, steps: [
    { no: 1, action: 'ask', slot: 'quantity', instruction: 'Ask how many gallons' },
    { no: 2, action: 'ask', slot: 'schedule', instruction: 'Ask when to deliver' },
    { no: 3, action: 'tool', tool: 'pos.order.quote', instruction: 'Quote the order' },
    { no: 4, action: 'confirm', instruction: 'Ask for a yes' },
  ] };
  const text = renderProcedureProgress(proc, { slots: { quantity: 3 } });
  assert.match(text, /1\. done \(quantity = 3\)/);
  assert.match(text, /2\. NOW/);
  assert.match(text, /Do step 2 now/);
  const later = renderProcedureProgress(proc, { slots: { quantity: 3, schedule: 'bukas' }, toolRuns: [{ tool: 'pos.order.quote', ok: false }] });
  assert.match(later, /3\. failed/);
  assert.match(later, /4\. NOW/);
});

test('rated replies: good and corrected become patterns, bad and passed-over become things to avoid', () => {
  const r = pickRated({
    userText: 'magkano refill ng slim',
    feedback: [
      { feedback: 'up', customer: 'magkano slim refill', reply: 'PHP 30 po ang slim refill. Order na po ba?', at: 2 },
      { feedback: 'down', customer: 'magkano refill', reply: 'Hello! I am your assistant!!!', note: 'too generic', at: 3 },
      { feedback: 'correction', customer: 'presyo slim', reply: 'Hindi ko alam.', corrected_reply: 'Ang slim refill po ay PHP 30.', at: 1 },
    ],
    suggestions: [{ utterance: 'magkano', response_text: 'PHP 30 po.', rejected_texts: ['Wala akong alam diyan.'], at: 4 }],
  });
  assert.equal(r.good[0].reply, 'PHP 30 po ang slim refill. Order na po ba?');
  assert.ok(r.good.some((g) => g.reply === 'Ang slim refill po ay PHP 30.'));
  assert.ok(r.bad.some((b) => b.reply === 'Hindi ko alam.'));
  assert.ok(r.bad.some((b) => b.note === 'too generic'));
  assert.ok(r.bad.some((b) => b.reply === 'Wala akong alam diyan.'));
});

const base = {
  userText: 'Magkano ang refill?', intent: { name: 'water_price', scope: 'water', slot_schema: [] },
  session: { slots: {}, recent_replies: [] }, mergedSlots: {}, missingSlots: [], slotSchema: [], action: 'respond',
  promoted: [], knowledge: [], examples: [],
};

test('the composer sees the tool message, ratings and the follow-up rule', async () => {
  let prompt = '';
  await composeTurn({
    ...base,
    toolResult: { ok: true, tool: 'custom.orders', message: 'No matching records.', data: [] },
    recentReplies: [],
    rated: { good: [{ customer: 'magkano', reply: 'PHP 30 po.' }], bad: [{ customer: 'magkano', reply: 'Ewan ko.', note: 'unhelpful' }] },
    generate: async (a) => { prompt = a.prompt; return { text: 'Wala pa po kaming record niyan. May iba pa po ba?' }; },
  });
  assert.match(prompt, /message: No matching records\./);
  assert.match(prompt, /found: nothing/);
  assert.match(prompt, /ran but found nothing/);
  assert.match(prompt, /RATED GOOD[\s\S]*PHP 30 po\./);
  assert.match(prompt, /RATED BAD[\s\S]*Ewan ko\.[\s\S]*WHY: unhelpful/);
  assert.match(prompt, /End with one short follow-up/);
});

test('a drafted reply that repeats the last one is written again', async () => {
  const last = 'Ang refill po ay PHP 30. Gusto ninyo po bang mag-order?';
  const prompts = [];
  const r = await composeTurn({
    ...base, recentReplies: [last],
    generate: async (a) => { prompts.push(a.prompt); return { text: prompts.length === 1 ? last : 'Pwede ko rin pong i-check kung kailan ang next delivery ninyo.' }; },
  });
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /REPEATS A REPLY ALREADY SENT/);
  assert.equal(r.reply, 'Pwede ko rin pong i-check kung kailan ang next delivery ninyo.');
  assert.equal(r.trace.repeat.retried, true);
});

test('a reply that still repeats moves the conversation forward instead', async () => {
  const last = 'Ang refill po ay PHP 30. Gusto ninyo po bang mag-order?';
  const r = await composeTurn({ ...base, recentReplies: [last], generate: async () => ({ text: last }) });
  assert.notEqual(r.reply, last);
  assert.match(r.reply, /iba pa po/);
  assert.equal(r.trace.repeat.replaced, true);
});

test('walking away mid-question closes too; a new request after it does not', () => {
  for (const t of ['ay wag na pala, salamat po', 'huwag na po', 'never mind']) assert.equal(isClosing(t), true, t);
  assert.equal(isClosing('wag na pala, mag-order ako ng 3'), false);
});

test('the same answer again with a sentence added is a repeat', () => {
  const a = 'We have three products: QA refill pickup for 35 pesos, QA reminder refill for 35 pesos, and QA scheduled refill for 35 pesos. Which one?';
  assert.equal(isRepeat(`${a} Do you want to order now?`, [a]), true);
  assert.equal(isRepeat('Saan po namin ide-deliver ang order ninyo?', [a]), false);
});
