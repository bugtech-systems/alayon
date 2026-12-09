// Goal simulations without a database: when a goal counts as reached, how the persona
// answers, and how a file scenario becomes a store scenario (src/evals/simulate.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { goalReached, personaAnswer, scriptOf, scenarioFromTemplate } from '../src/evals/simulate.js';

test('a confirmation goal needs the yes/no question with the right details', () => {
  const goal = { reach_awaiting: 'confirmation', reach_intent: 'order_create', with_slots: { quantity: 2 } };
  const asking = { intent: 'order_create', awaiting: 'confirmation', slots: { quantity: '2' }, pending_action: { intent: 'order_create', tool: 'order.create' } };
  assert.equal(goalReached(goal, asking).reached, true);
  assert.equal(goalReached(goal, { ...asking, slots: { quantity: 3 } }).reached, false);
  assert.equal(goalReached(goal, { ...asking, awaiting: 'slot' }).reached, false);
  assert.equal(goalReached({ ...goal, tool: 'order.cancel' }, asking).reached, false);
});

test('an intent goal is reached once nothing is left to ask', () => {
  const goal = { reach_intent: 'water_price', reply_includes: ['30'] };
  assert.equal(goalReached(goal, { intent: 'water_price', awaiting: null, reply: 'PHP 30 po' }).reached, true);
  assert.equal(goalReached(goal, { intent: 'water_price', awaiting: 'slot', reply: 'PHP 30 po' }).reached, false);
  assert.equal(goalReached(goal, { intent: 'help_menu', awaiting: null, reply: 'PHP 30 po' }).reached, false);
});

test('the persona answers only what it knows, as slot lines', () => {
  assert.deepEqual(personaAnswer(['quantity', 'Product'], { quantity: 2, product: 'slim' }), { text: 'quantity: 2\nProduct: slim', missing: [] });
  assert.deepEqual(personaAnswer(['schedule'], { quantity: 2 }), { text: '', missing: ['schedule'] });
});

test('scripts accept plain strings and drop empty turns', () => {
  assert.deepEqual(scriptOf(['Order po', { user: ' ' }, { user: 'bukas', expect: { intent: 'x' } }]),
    [{ user: 'Order po', expect: null, soft: null }, { user: 'bukas', expect: { intent: 'x' }, soft: null }]);
});

test('a template becomes a scenario that stops before the yes', () => {
  const sc = scenarioFromTemplate({
    id: 'order_two', title: 'Order two', category: 'pos_order',
    turns: [
      { user: 'Order po ng 2 slim bukas', expect: { intent: 'order_create', awaiting: 'confirmation' } },
      { user: 'Oo po', expect: { write_ok: 'order.create' } },
    ],
  });
  assert.deepEqual(sc.turns.map((t) => t.user), ['Order po ng 2 slim bukas']);
  assert.deepEqual(sc.goal, { reach_awaiting: 'confirmation', reach_intent: 'order_create', max_turns: 8 });
  assert.equal(sc.template_id, 'order_two');
});

test('a template with only a soft intent aims for the first one listed', () => {
  const sc = scenarioFromTemplate({ id: 't', title: 'Price', turns: [{ user: 'Magkano po?', expect: { no_write: true }, soft: { intent: ['product_information', 'order_start'] } }] });
  assert.equal(sc.goal.reach_intent, 'product_information');
  assert.equal(sc.goal.reach_awaiting, undefined);
});
