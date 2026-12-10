// Picking the product an order names (pos/data.js). No POS, no DB.
import test from 'node:test';
import assert from 'node:assert/strict';
import { matchProducts, pickProduct, productWordsFromMessage } from '../src/pos/data.js';

const menu = [
  { name: 'Alice Ice Cream', price_cents: 1500 },
  { name: 'Coke', price_cents: 6000 },
  { name: 'Belly Burger', price_cents: 15000 },
  { name: 'Cheese Sticks', price_cents: 16000 },
];
const water = [
  { name: 'Refill · 5-gal round', price_cents: 3000 },
  { name: 'Refill · slim', price_cents: 3000 },
  { name: 'Alkaline refill · 5-gal round', price_cents: 5000 },
];

test('order message keeps only the product words', () => {
  assert.equal(productWordsFromMessage('Pa-order po ng 2 Cheese Sticks'), 'cheese sticks');
  assert.equal(productWordsFromMessage('Oo, tuloy po'), '');
  assert.equal(productWordsFromMessage(''), '');
});

test('the named product wins over the cheapest one', () => {
  assert.equal(matchProducts(menu, productWordsFromMessage('Pa-order po ng 2 Cheese Sticks'))[0].name, 'Cheese Sticks');
  assert.equal(matchProducts(menu, productWordsFromMessage('isa pong belly burger'))[0].name, 'Belly Burger');
  assert.equal(matchProducts(water, productWordsFromMessage('order 2 alkaline'))[0].name, 'Alkaline refill · 5-gal round');
});

test('a message that names no product matches nothing (the caller falls back)', () => {
  // No product words at all: quoteOrder passes '' and pickRefillProduct skips matching.
  assert.equal(productWordsFromMessage('pa-deliver po bukas'), '');
  assert.equal(matchProducts(menu, productWordsFromMessage('sige, yung masarap')).length, 0);
});

test('an order picks the named item, a water store falls back to its plain refill, a menu never guesses', () => {
  assert.equal(pickProduct(menu, { size: 'cheese sticks' }).name, 'Cheese Sticks');
  // A restaurant: words that match nothing, or no words, give no product (the agent asks).
  assert.equal(pickProduct(menu, { size: 'tubig' }), null);
  assert.equal(pickProduct(menu, {}), null);
  // A water store: "tubig" means its regular refill; a named size wins.
  assert.equal(pickProduct(water, { size: 'tubig' }).name, 'Refill · 5-gal round');
  assert.equal(pickProduct(water, { size: 'slim' }).name, 'Refill · slim');
  assert.equal(pickProduct(water, {}).name, 'Refill · 5-gal round');
});
