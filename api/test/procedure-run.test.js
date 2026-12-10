// Typed procedures (Studio v2 §6.1): the walker and the tool runner, no database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Procedure } from '../src/memory/schemas.js';
import { evalCondition, isTypedProcedure, procedureTools, resolveStepArgs, runProcedure, walkProcedure } from '../src/langchain/procedureRun.js';
import { renderProcedure } from '../src/memory/prompt.js';

const order = Procedure.parse({
  intent: 'order_water',
  goal: 'The order is placed',
  steps: [
    { action: 'ask', slot: 'quantity', instruction: 'Ask how many gallons' },
    { action: 'ask', slot: 'delivery_date', instruction: 'Ask when to deliver' },
    { action: 'tool', tool: 'water.inventory', instruction: 'Check stock', on_failure: 6 },
    { action: 'confirm', instruction: 'Confirm the total' },
    { action: 'tool', tool: 'water.order.create', args_from: { quantity: '{{slots.quantity}}', note: 'Deliver {{slots.delivery_date}}' }, instruction: 'Place the order' },
    { action: 'respond', instruction: 'Say the order is placed, or that stock ran out' },
  ],
});

test('a step type says what it does, and the schema checks each type', () => {
  assert.equal(isTypedProcedure(order), true);
  assert.equal(isTypedProcedure({ steps: [{ instruction: 'x', tool: null }] }), false);
  assert.deepEqual(procedureTools(order), ['water.inventory', 'water.order.create']);
  assert.deepEqual(order.steps[4].args_map, { quantity: '{{slots.quantity}}', note: 'Deliver {{slots.delivery_date}}' });
  const bad = Procedure.safeParse({ intent: 'x_y', goal: 'g', steps: [
    { action: 'ask', instruction: 'Ask' },
    { action: 'branch', when: 'rm -rf /', instruction: 'Branch' },
    { action: 'branch', when: 'slots.a', goto: 9, instruction: 'Branch far' },
  ] });
  assert.equal(bad.success, false);
  const paths = bad.error.issues.map((i) => i.path.join('.'));
  assert.ok(paths.includes('steps.0.slot'));
  assert.ok(paths.includes('steps.1.when'));
  assert.ok(paths.includes('steps.1.goto'));
  assert.ok(paths.includes('steps.2.goto'));
  assert.match(renderProcedure({ ...order, id: 'p1', version: 1 }), /1\. \[ask quantity\] Ask how many gallons/);
});

test('conditions read slots, customer fields and tool results', () => {
  const ctx = { slots: { quantity: '6', kind: 'Refill' }, customer: { vip: true }, tools: { 'water.inventory': { ok: true, data: { available: 4 } } } };
  assert.equal(evalCondition('slots.quantity > 5', ctx), true);
  assert.equal(evalCondition('slots.kind == "refill" and customer.vip', ctx), true);
  assert.equal(evalCondition('tool.water.inventory.ok and tool.water.inventory.available < slots.quantity', ctx), false, 'compares with a number only');
  assert.equal(evalCondition('tool.water.inventory.available < 5', ctx), true);
  assert.equal(evalCondition('!slots.address or slots.quantity == 1', ctx), true);
  assert.equal(evalCondition('tool.water.order.create.ok', ctx), false, 'a tool that did not run is not ok');
  assert.equal(evalCondition('nonsense here', ctx), false);
});

test('the walk stops at the first step the turn cannot pass', () => {
  assert.deepEqual(walkProcedure(order, { slots: {} }).stop, { kind: 'ask', step: 1, slot: 'quantity' });
  assert.deepEqual(walkProcedure(order, { slots: { quantity: 3 } }).stop, { kind: 'ask', step: 2, slot: 'delivery_date' });
  const full = { quantity: 3, delivery_date: 'bukas' };
  assert.deepEqual(walkProcedure(order, { slots: full }).stop, { kind: 'tool', step: 3, tool: 'water.inventory' });
  const tools = { 'water.inventory': { ok: true } };
  assert.deepEqual(walkProcedure(order, { slots: full, tools }).stop, { kind: 'confirm', step: 4 });
  assert.deepEqual(walkProcedure(order, { slots: full, tools, confirmed: true }).stop, { kind: 'tool', step: 5, tool: 'water.order.create' });
  const failed = walkProcedure(order, { slots: full, tools: { 'water.inventory': { ok: false } } });
  assert.deepEqual(failed.path, [1, 2, 3, 6], 'on_failure jumps to the respond step');
  assert.deepEqual(failed.notes, ['Say the order is placed, or that stock ran out']);
});

test('a branch jumps when its condition holds', () => {
  const p = Procedure.parse({ intent: 'refill', goal: 'g', steps: [
    { action: 'branch', when: 'slots.quantity >= 10', goto: 3, instruction: 'Bulk orders skip the stock check' },
    { action: 'tool', tool: 'water.inventory', instruction: 'Check stock' },
    { action: 'respond', instruction: 'Answer' },
  ] });
  assert.deepEqual(walkProcedure(p, { slots: { quantity: 12 } }).path, [1, 3]);
  assert.equal(walkProcedure(p, { slots: { quantity: 2 } }).stop.tool, 'water.inventory');
  const loop = Procedure.parse({ intent: 'loop_x', goal: 'g', steps: [{ action: 'branch', when: 'slots.a', goto: 1, instruction: 'forever' }] });
  assert.equal(walkProcedure(loop, { slots: { a: 1 } }).stop.kind, 'loop');
});

test('arguments come from slots, keeping a whole value\'s type', () => {
  assert.deepEqual(resolveStepArgs({ quantity: '{{slots.quantity}}', note: 'Deliver {{slots.when}}', flag: true, empty: '{{slots.none}}' }, { slots: { quantity: 3, when: 'bukas' } }),
    { quantity: 3, note: 'Deliver bukas', flag: true });
});

test('running the steps calls reads, stops before a write until confirmed, then writes', async () => {
  const specs = { 'water.inventory': { requires: [] }, 'water.order.create': { write: true, requires: ['quantity', 'delivery_date'] } };
  const calls = [];
  const callTool = async (name, args) => { calls.push([name, args]); return { ok: true, data: { name } }; };
  const slots = { quantity: 3, delivery_date: 'bukas' };
  const first = await runProcedure({ procedure: order, slots, toolSpec: (n) => specs[n], callTool });
  assert.deepEqual(first.toolRuns.map((r) => r.tool), ['water.inventory']);
  assert.equal(first.walk.stop.kind, 'confirm');
  calls.length = 0;
  const yes = await runProcedure({ procedure: order, slots, confirmed: true, toolSpec: (n) => specs[n], callTool });
  assert.deepEqual(calls.map((c) => c[0]), ['water.inventory', 'water.order.create']);
  assert.deepEqual(calls[1][1], { quantity: 3, note: 'Deliver bukas', delivery_date: 'bukas' }, 'required args fall back to slots of the same name');
  assert.equal(yes.walk.stop.kind, 'done');
  assert.deepEqual(yes.toolRuns.map((r) => r.step), [3, 5]);

  // No confirm step: a write still waits for a yes.
  const bare = Procedure.parse({ intent: 'bare', goal: 'g', steps: [{ action: 'tool', tool: 'water.order.create', instruction: 'Place it' }] });
  calls.length = 0;
  const held = await runProcedure({ procedure: bare, slots, toolSpec: (n) => specs[n], callTool });
  assert.equal(calls.length, 0);
  assert.equal(held.walk.stop.kind, 'confirm');
  assert.equal(held.toolRuns[0].error, 'confirmation_required');
});
