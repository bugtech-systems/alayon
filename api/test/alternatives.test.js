// Alternative replies (Playground "Show alternatives"): the turn's own prompt without its
// style examples, the earlier wordings named, and the same safety flags as a live reply.
import test from 'node:test';
import assert from 'node:assert/strict';
import { composeAlternative, REPLY_STYLES } from '../src/langchain/compose.js';

const trace = {
  model: 'm', system: 'sys',
  user_payload: '# INTENT\norder_create\n\n# STYLE EXAMPLES (tone)\n    CUSTOMER: Hindi na po\n    REPLY: Okay po, wala na po.\n\n# LANGUAGE\nTaglish',
};

test('drops style examples, keeps the facts and names the wording to avoid', async () => {
  let seen = null;
  const out = await composeAlternative(trace, REPLY_STYLES[0], {
    original: 'Okay po, wala na po.',
    generate: async (req) => { seen = req; return { text: 'Sige po, kinansela na natin.' }; },
  });
  assert.doesNotMatch(seen.prompt, /STYLE EXAMPLES/);
  assert.match(seen.prompt, /# INTENT\norder_create/);
  assert.match(seen.prompt, /# LANGUAGE\nTaglish/);
  assert.match(seen.prompt, /do not repeat them\):\n- Okay po, wala na po\./);
  assert.equal(seen.temperature, REPLY_STYLES[0].temperature);
  assert.deepEqual(out.flags, []);
  assert.equal(out.text, 'Sige po, kinansela na natin.');
});

test('flags a copy of the original and a claimed write', async () => {
  const same = await composeAlternative(trace, REPLY_STYLES[1], { original: 'Okay po,  wala na po.', generate: async () => ({ text: 'okay po, wala na po.' }) });
  assert.ok(same.flags.includes('same_as_original'));
  const wrote = await composeAlternative(trace, REPLY_STYLES[1], { generate: async () => ({ text: 'Your order has been placed!' }) });
  assert.ok(wrote.flags.includes('claims_write'));
});

test('a number that is not in the turn facts makes the alternative unpickable', async () => {
  const t = { ...trace, user_payload: `${trace.user_payload}

# TOOL RESULT
Alice Ice Cream PHP 15.00` };
  const ok = await composeAlternative(t, REPLY_STYLES[0], { generate: async () => ({ text: 'Alice Ice Cream po ay PHP 15.' }) });
  assert.deepEqual(ok.flags, []);
  const bad = await composeAlternative(t, REPLY_STYLES[0], { generate: async () => ({ text: 'Ang 20-liter refill po ay PHP 150.' }) });
  assert.ok(bad.flags.includes('unverified'));
  assert.ok(bad.unverified.includes('150') || bad.unverified.some((u) => /150/.test(u)), JSON.stringify(bad.unverified));
});
