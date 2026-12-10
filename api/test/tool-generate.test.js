// Custom tool drafting (src/tools/generate.js) with a stand-in model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { draftFromAnswer, generateTool } from '../src/tools/generate.js';

test('a SQL answer becomes an editor draft; built-in arguments are not listed', () => {
  const d = draftFromAnswer({
    kind: 'sql', name: 'Orders This Month', description: 'Counts the customer orders this month.',
    query: 'SELECT count(*) AS orders FROM ai_sessions WHERE contact_number = {{customer_phone}} AND created_at > {{since}};',
    args: [{ name: 'customer_phone', type: 'string' }, { name: 'since', type: 'number', required: true }, { name: 'Bad Name!' }],
    sample_args: { since: 1796000000000 },
  });
  assert.equal(d.kind, 'sql');
  assert.equal(d.name, 'orders_this_month');
  assert.equal(d.config.query.endsWith(';'), false);
  assert.deepEqual(d.config.args, { since: 'number' });
  assert.deepEqual(d.config.required, ['since']);
  assert.deepEqual(d.sample_args, { since: '1796000000000' });
});

test('an API draft is checked; a bad one comes back with the reason, not an exception', async () => {
  const good = await generateTool('Look up loyalty points at https://loyalty.example.com', {
    kind: 'api',
    llm: async () => ({ model: 'm', text: JSON.stringify({ kind: 'api', name: 'loyalty_points', description: 'Loyalty points for the customer.', method: 'GET', url: 'https://loyalty.example.com/points/{{customer_phone}}', args: [] }) }),
  });
  assert.equal(good.error, null);
  assert.equal(good.draft.config.mutating, false);

  const bad = await generateTool('Delete old orders', {
    kind: 'api',
    llm: async () => ({ model: 'm', text: JSON.stringify({ name: 'x_tool', description: 'Calls it.', url: 'ftp://nope' }) }),
  });
  assert.ok(bad.draft);
  assert.match(bad.error, /http/);

  const none = await generateTool('anything at all', { kind: 'api', llm: async () => ({ model: 'm', text: 'sorry' }) });
  assert.equal(none.draft, null);
});
