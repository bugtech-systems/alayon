// The final response contract: plan, source guard and reply templates (Studio v2 §10).
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildResponsePlan, checkPlanSources, describeRun, factsOf, renderTemplate, replyTemplateOf, templateSyntaxError } from '../src/langchain/responsePlan.js';

test('plain templates render lists in a fixed shape and drop empty lines', () => {
  const view = { did: ['Checked stock', 'Checked price'], found: [{ label: 'Slim', value: '14' }, { label: 'Round', value: '3' }],
    answer: 'Meron po.', next: [], customer: { name: 'Ana' } };
  // Facts get lines of their own, whether the template puts them on one line or several.
  assert.equal(renderTemplate('{{did}}. {{found}} {{answer}}', view), 'Checked stock, Checked price.\n• Slim: 14\n• Round: 3\nMeron po.');
  assert.equal(renderTemplate('{{did}}.\n{{found}}\n{{answer}}', view), 'Checked stock, Checked price.\n• Slim: 14\n• Round: 3\nMeron po.');
  // A line whose placeholders are all empty disappears; text-only lines stay.
  assert.equal(renderTemplate('Hi {{customer.name}}!\n{{found}}\n{{next}}\n\n{{answer}}', { ...view, found: [] }), 'Hi Ana!\n\nMeron po.');
});

test('only plain placeholders can be saved', () => {
  assert.equal(templateSyntaxError(''), null);
  assert.equal(templateSyntaxError(null), null);
  assert.equal(templateSyntaxError('{{did}}. {{found}} {{customer.name}} {{ answer }}'), null);
  for (const bad of ['{{#found}}x{{/found}}', '{{^needs}}ok{{/needs}}', '{{did | join}}', '{{did | join:" · "}}', '{{.}}']) {
    assert.match(templateSyntaxError(bad), /plain placeholders/, bad);
  }
  assert.match(templateSyntaxError(42), /must be text/);
});

const stockRun = { tool: 'stock.check', ok: true, data: { item: 'slim', in_stock: 14, product_id: 'p_1', warehouse: { name: 'Main', open: true }, batches: [{}, {}] } };
const specs = { 'stock.check': { description: 'Check stock of an item. Reads inventory.' } };

test('a run is described by its tool, and failures and previews say so', () => {
  assert.equal(describeRun(stockRun, specs['stock.check']), 'Check stock of an item');
  assert.equal(describeRun({ tool: 'x.y', ok: false, error: 'sold out' }), 'x.y (failed: sold out)');
  assert.equal(describeRun({ tool: 'q', preview: true, ok: true }, { title: 'Quote' }), 'Quote (preview)');
});

test('facts are scalar fields, one nested level and list sizes; ids are left out', () => {
  assert.deepEqual(factsOf(stockRun).map((f) => `${f.label}=${f.value}`),
    ['Item=slim', 'In stock=14', 'Warehouse name=Main', 'Warehouse open=yes', 'Batches=2']);
  assert.ok(factsOf(stockRun).every((f) => f.source === 'tool:stock.check'));
  assert.deepEqual(factsOf({ tool: 't', ok: false, data: { a: 1 } }), []);
  assert.deepEqual(factsOf(stockRun, { output: { fields: ['in_stock', 'warehouse.name'] } }).map((f) => f.value), ['14', 'Main']);
});

test('the plan carries process, facts, answer, needs, confirmation and next intents', () => {
  const intent = { name: 'order_create', description: 'Place an order', next_intents: ['order_status'],
    slot_schema: [{ name: 'quantity', prompt: 'Ilan po?' }, 'item'] };
  const ask = buildResponsePlan({ intent, action: 'ask', answer: ' Ilan po? ', missingSlots: ['quantity', { name: 'item' }] });
  assert.deepEqual(ask, { did: [], found: [], answer: 'Ilan po?', needs: ['Ilan po?', 'Item'], next: ['order_status'] });
  const confirm = buildResponsePlan({ intent, action: 'confirm', awaiting: 'confirmation', confirmArgs: { quantity: 2, meta: {} } });
  assert.deepEqual(confirm.confirm, { action: 'Place an order', summary: { Quantity: '2' } });
  const done = buildResponsePlan({ intent: {}, toolRuns: [stockRun], toolSpec: (n) => specs[n], answer: 'Meron po.' });
  assert.deepEqual(done.did, ['Check stock of an item']);
  assert.equal(done.found.length, 5);
  assert.equal(done.next, undefined);
});

test('the guard keeps only values their source holds', () => {
  const plan = { did: [], answer: '', found: [
    { label: 'In stock', value: '14', source: 'tool:stock.check' },
    { label: 'Price', value: '₱35', source: 'tool:stock.check' },
    { label: 'Hours', value: '8am to 5pm', source: 'knowledge:k1' },
    { label: 'Made up', value: 'free delivery' },
    { label: 'Other tool', value: 'slim', source: 'tool:not.run' },
  ] };
  const { plan: checked, dropped } = checkPlanSources(plan, { toolRuns: [stockRun], knowledge: [{ id: 'k1', text: 'Open 8am to 5pm daily' }] });
  assert.deepEqual(checked.found.map((f) => f.label), ['In stock', 'Hours']);
  assert.deepEqual(dropped.map((f) => `${f.label}:${f.reason}`), ['Price:not_in_source', 'Made up:no_source', 'Other tool:no_source']);
});

test('templates render values, lists, sections and inverted sections', () => {
  const view = { did: ['Checked stock', 'Checked price'], found: [{ label: 'Slim', value: '14' }, { label: 'Round', value: '3' }],
    answer: 'Meron po.', next: ['mag-order'], needs: [], customer: { name: 'Ana' } };
  const tpl = 'Hi {{customer.name}}! {{did | join:" at "}}.\n{{#found}}• {{label}}: {{value}}\n{{/found}}{{answer}}\n{{#next}}Gusto n\'yo po bang {{.}}?{{/next}}{{^needs}}{{/needs}}{{#needs}}Kailangan: {{.}}{{/needs}}';
  assert.equal(renderTemplate(tpl, view), "Hi Ana! Checked stock at Checked price.\n• Slim: 14\n• Round: 3\nMeron po.\nGusto n'yo po bang mag-order?");
  assert.equal(renderTemplate('{{missing}}{{#none}}x{{/none}}{{^none}}empty{{/none}} {{did}}', { did: ['a', 'b'] }), 'empty a, b');
  assert.equal(replyTemplateOf({ metadata: { reply_template: '  ' } }), null);
  assert.equal(replyTemplateOf({ metadata: { reply_template: '{{answer}}' } }), '{{answer}}');
});
