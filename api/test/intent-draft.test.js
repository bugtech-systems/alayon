// Intent drafting and checks (intents/draft.js) with a stubbed model. No DB, no Ollama.
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkIntent, draftIntentFromProposal } from '../src/intents/draft.js';

const tools = new Map([
  ['water.order.create', { name: 'water.order.create', mutating: true, args: { contact_number: 'string', quantity: 'number', schedule: 'string' }, required_args: ['contact_number', 'quantity'] }],
  ['water.next_delivery', { name: 'water.next_delivery', mutating: false, args: { contact_number: 'string' }, required_args: [] }],
]);
const intents = [
  { name: 'order_create', scope: 'orders', description: 'Place an order' },
  { name: 'order_status', scope: 'orders', description: 'Where is my order' },
  { name: 'alayon_help', scope: 'help', description: 'Help' },
];
const utterances = ['pwede po ba magpa-deliver bukas ng 3 galon', 'order ako 2 galon later', 'pa-refill po 4 slim'];
const stub = (obj) => async () => ({ text: typeof obj === 'string' ? obj : JSON.stringify(obj), model: 'stub-model' });

const modelDraft = {
  name: 'Scheduled Refill', title: 'Scheduled refill order',
  description: 'Customer wants containers refilled and delivered on a given day.',
  scope: 'orders', flow_mode: 'guided', priority: 5, confidence_threshold: 0.6,
  examples: ['refill po bukas', 'deliver 3 galon sa Sabado', 'pa-schedule ng refill'],
  slot_schema: [
    { name: 'quantity', type: 'integer', label: 'Quantity', prompt: 'Ilang galon po?', example: 3, required: true },
    { name: 'schedule', type: 'date', label: 'Day', prompt: 'Kailan po?', required: 'true' },
  ],
  tool_name: 'water.order.create',
  tool_payload_map: { quantity: 'quantity', colour: 'quantity' },
  confirmation_required: false,
  confirmation_template: 'Itutuloy ko po ba ang {{slots.quantity}} galon sa {{slots.schedule}}?',
  response_template: 'Na-order na po: {{tool.reference}}.',
  next_intents: ['order_status', 'made_up_intent'],
  procedure_steps: [{ instruction: 'Ask for quantity and day', tool: null }, { instruction: 'Create the order', tool: 'pos.magic' }],
  knowledge_needed: ['Delivery cut-off time'],
};

test('a model draft becomes a complete, checked intent form', async () => {
  const out = await draftIntentFromProposal({ utterances, suggestedName: 'refill_schedule', tools, intents, llm: stub(modelDraft) });
  assert.equal(out.drafted_by, 'model');
  assert.equal(out.model, 'stub-model');
  assert.equal(out.ok, true, JSON.stringify(out.checks));
  const d = out.draft;
  assert.equal(d.name, 'scheduled_refill');
  assert.equal(d.title, 'Scheduled refill order');
  assert.equal(d.requires_tool, true);
  assert.equal(d.confirmation_required, true, 'a write tool always confirms');
  assert.deepEqual(d.tool_payload_map, { quantity: 'quantity', schedule: 'schedule' });
  assert.deepEqual(d.next_intents, ['order_status']);
  for (const u of utterances) assert.ok(d.examples.includes(u), `keeps "${u}"`);
  assert.equal(d.slot_schema[0].example, '3');
  assert.equal(d.slot_schema[1].required, true);
  assert.equal(d.procedure_steps[1].tool, null, 'unknown step tool removed');
  const fixed = out.checks.filter((c) => c.level === 'fixed').map((c) => c.path);
  for (const p of ['confirmation_required', 'next_intents', 'tool_payload_map.colour', 'tool_payload_map.schedule', 'procedure_steps.1.tool']) {
    assert.ok(fixed.includes(p), `reports the fix at ${p}: ${fixed}`);
  }
});

test('an unknown tool is dropped with its payload map', () => {
  const { draft, checks } = checkIntent({ ...modelDraft, name: 'x_intent', tool_name: 'pos.teleport' }, { tools, intents });
  assert.equal(draft.tool_name, null);
  assert.equal(draft.requires_tool, false);
  assert.deepEqual(draft.tool_payload_map, {});
  assert.ok(checks.some((c) => c.path === 'tool_name' && c.level === 'fixed'));
  assert.ok(checks.some((c) => c.path === 'response_template' && /needs a tool/.test(c.message)));
});

test('when the model fails the draft starts from the customer messages', async () => {
  const down = await draftIntentFromProposal({ utterances, suggestedName: 'refill_schedule', tools, intents, llm: async () => { throw new Error('ollama down'); } });
  assert.equal(down.drafted_by, 'baseline');
  assert.equal(down.draft.name, 'refill_schedule');
  assert.deepEqual(down.draft.examples, utterances);
  assert.match(down.checks[0].message, /ollama down/);

  const prose = await draftIntentFromProposal({ utterances, suggestedName: null, tools, intents, llm: stub('Sure! Here is an intent: refill') });
  assert.equal(prose.drafted_by, 'baseline');
  assert.equal(prose.draft.name, 'new_intent');
  assert.match(prose.checks[0].message, /did not return JSON/);
});

test('a draft that does not fit the shape falls back instead of failing', async () => {
  const out = await draftIntentFromProposal({ utterances, suggestedName: 'refill_schedule', tools, intents, llm: stub({ ...modelDraft, scope: 'NOT A SCOPE!' }) });
  assert.equal(out.drafted_by, 'baseline');
  assert.ok(out.draft);
  assert.match(out.checks[0].message, /unusable/);
});

test('form errors: duplicate slots, too few examples, live prices in a template', () => {
  const { ok, checks } = checkIntent({
    name: 'price_promo', title: 'Promo', description: 'Tells customers about the current promo.',
    examples: ['promo?'],
    slot_schema: [{ name: 'size' }, { name: 'size' }],
    response_template: 'Promo po: ₱25 lang ang refill ngayong linggo!',
  }, { tools, intents });
  assert.equal(ok, false);
  assert.ok(checks.some((c) => c.level === 'error' && c.path === 'examples'));
  assert.ok(checks.some((c) => c.level === 'error' && c.path === 'slot_schema.1.name'));
  assert.ok(checks.some((c) => c.level === 'warning' && c.path === 'response_template' && /water.products.list/.test(c.message)));
});

test('editing an intent does not warn that its own name exists; a new one with that name does', () => {
  const base = { name: 'order_status', title: 'Order status', description: 'Where is the order now.', examples: ['asan order ko', 'status po', 'na-deliver na ba'] };
  assert.ok(!checkIntent(base, { tools, intents, editing: 'order_status' }).checks.some((c) => c.path === 'name'));
  assert.ok(checkIntent(base, { tools, intents }).checks.some((c) => c.path === 'name' && c.level === 'warning'));
});

test('few examples on an intent taught by Memory is a warning, not an error', () => {
  const draft = { name: 'order_status', title: 'Order status', description: 'Where is the order now.', examples: ['asan order ko'] };
  const bare = checkIntent(draft, { tools, intents, editing: 'order_status' });
  assert.ok(bare.checks.some((c) => c.level === 'error' && c.path === 'examples'));
  const taught = checkIntent(draft, { tools, intents, editing: 'order_status', trained: 12 });
  assert.ok(!taught.checks.some((c) => c.level === 'error' && c.path === 'examples'));
  assert.ok(taught.checks.some((c) => c.level === 'warning' && c.path === 'examples'));
});
