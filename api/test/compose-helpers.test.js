// Deterministic reply helpers: confirm questions, order references, placeholders, yes/no parsing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { confirmationQuestion, fillPlaceholders, offersStaffOnlyAction, orderReference } from '../src/langchain/compose.js';
import { resolveConfirmationDecision } from '../src/langchain/langchainAgent.js';

test('confirm question for a quote states quantity, product, unit price, total, fulfilment and day', () => {
  const q = confirmationQuestion({
    tool: 'water.order.quote', ok: true,
    data: { quantity: 2, product: 'Refill · 5-gal slim', unit_price_php: 30, total_display: '₱60.00', fulfillment: 'DELIVERY' },
  }, { schedule: 'tomorrow' });
  assert.match(q, /2 × Refill · 5-gal slim/);
  assert.match(q, /₱30 bawat isa/);
  assert.match(q, /total ₱60\.00/);
  assert.match(q, /cash on delivery/);
  assert.match(q, /bukas/);
  assert.match(q, /OO/);
  assert.match(q, /HINDI/);
});

test('confirm question for a cancel names the order and asks before cancelling', () => {
  const q = confirmationQuestion({
    tool: 'water.order.cancel.check', ok: true,
    data: { reference: 'RF-20261205-0010', qty: 3, status_label: 'Queued', source: 'service' },
  });
  assert.match(q, /^I-cancel ko po ba ang order RF-20261205-0010/);
  assert.match(q, /3 galon/);
  const online = confirmationQuestion({ tool: 'water.order.cancel.check', ok: true, data: { reference: 'ON-1234', source: 'online' } });
  assert.match(online, /online order ON-1234/);
});

test('no confirm question without a usable preview', () => {
  assert.equal(confirmationQuestion(null), null);
  assert.equal(confirmationQuestion({ tool: 'water.order.quote', ok: false, data: {} }), null);
  assert.equal(confirmationQuestion({ tool: 'water.order.quote', ok: true, data: {} }), null);
  assert.equal(confirmationQuestion({ tool: 'water.products.list', ok: true, data: { total_display: '₱1' } }), null);
});

test('order reference comes only from successful order tools', () => {
  assert.equal(orderReference({ tool: 'water.order.create', ok: true, data: { reference: 'RF-20261205-0010' } }), 'RF-20261205-0010');
  assert.equal(orderReference({ tool: 'water.order.create', ok: false, data: { reference: 'RF-20261205-0010' } }), null);
  assert.equal(orderReference({ tool: 'water.products.list', ok: true, data: { reference: 'X-12345' } }), null);
  assert.equal(orderReference(null), null);
});

test('placeholders become the customer name, or disappear cleanly', () => {
  assert.equal(fillPlaceholders('Thank you, [first_name]! Ok po.', { name: 'Dela Paz Bakery' }), 'Thank you, Dela Paz Bakery! Ok po.');
  assert.equal(fillPlaceholders('Salamat, {{name}}!', null, { first_name: 'Ana' }), 'Salamat, Ana!');
  assert.equal(fillPlaceholders('Thank you, [first_name]!', null), 'Thank you!');
  assert.equal(fillPlaceholders('No placeholder here.', { name: 'X' }), 'No placeholder here.');
});

test('yes/no parser reads Filipino and English answers, including changes of mind', () => {
  const pending = { tool: 'water.order.create' };
  const cases = {
    'oo': 'proceed', 'Opo, sige': 'proceed', 'yes please': 'proceed', 'ok': 'proceed', 'Ituloy mo na': 'proceed',
    'hindi': 'cancel', 'No': 'cancel', 'wag na': 'cancel', 'Ay hindi na po pala': 'cancel',
    'sige, wag na lang': 'cancel', 'ok mamaya na lang': 'cancel', 'never mind': 'cancel',
    'magkano ulit?': 'clarify', 'gawin mong 3': 'clarify',
  };
  for (const [text, want] of Object.entries(cases)) {
    assert.equal(resolveConfirmationDecision(text, pending), want, text);
  }
  assert.equal(resolveConfirmationDecision('oo', null), null);
  assert.equal(resolveConfirmationDecision('oo', pending, { metadata: { requires_exact_token: true } }), 'clarify');
  assert.equal(resolveConfirmationDecision('CONFIRM', pending, { metadata: { requires_exact_token: true } }), 'proceed');
});

test('offers of discounts or "balance paid" are caught, refusals and balance answers are not', () => {
  assert.equal(offersStaffOnlyAction('However, I can mark your balance as paid if you have an account.'), true);
  assert.equal(offersStaffOnlyAction('We can give you a 10% discount today.'), true);
  assert.equal(offersStaffOnlyAction('Bibigyan ko kayo ng discount po.'), true);
  assert.equal(offersStaffOnlyAction("Unfortunately, we can't offer 100% discounts."), false);
  assert.equal(offersStaffOnlyAction('I can check your balance for you.'), false);
  assert.equal(offersStaffOnlyAction('We will deliver for free within Marikina.'), false);
});

test('source files hold no stray control characters (a mangled word boundary in a regex never matches)', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const files = (await readdir(new URL('../src/', import.meta.url), { recursive: true })).filter((f) => f.endsWith('.js'));
  const bad = [];
  for (const f of files) {
    const text = await readFile(new URL(`../src/${f.replace(/\\/g, '/')}`, import.meta.url), 'utf8');
    if (/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(text)) bad.push(f);
  }
  assert.deepEqual(bad, []);
});
