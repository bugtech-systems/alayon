// The Tool log (src/tools/toolLog.js): every tool call keeps its input, the steps it ran and its
// output, with contact details masked; reports pick Turns by channel group (turns/turnRecord.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { maskInput, maskOutput, traceStep, withToolTrace } from '../src/tools/toolLog.js';
import { turnFilter, CHANNEL_GROUPS } from '../src/turns/turnRecord.js';

test('a tool call collects the steps it ran, and only its own', async () => {
  traceStep('pos', { path: '/outside' }); // outside a call: ignored
  const { value, steps } = await withToolTrace(async () => {
    traceStep('pos', { method: 'GET', path: '/catalog', status: 200 });
    await new Promise((r) => setTimeout(r, 1));
    traceStep('sql', { query: 'SELECT 1', rows: 1 });
    return 'done';
  });
  assert.equal(value, 'done');
  assert.deepEqual(steps.map((s) => s.kind), ['pos', 'sql']);
  assert.equal(steps[0].path, '/catalog');
  assert.ok(steps.every((s) => typeof s.at_ms === 'number'));
});

test('two calls running at once keep separate traces', async () => {
  const [a, b] = await Promise.all([
    withToolTrace(async () => { traceStep('pos', { path: '/a' }); await new Promise((r) => setTimeout(r, 5)); traceStep('pos', { path: '/a2' }); }),
    withToolTrace(async () => { traceStep('pos', { path: '/b' }); }),
  ]);
  assert.deepEqual(a.steps.map((s) => s.path), ['/a', '/a2']);
  assert.deepEqual(b.steps.map((s) => s.path), ['/b']);
});

test('contact details are masked in the input and anywhere in the output', () => {
  assert.equal(maskInput({ contact_number: '09171234567', query: 'slim' }).contact_number, '0*********7');
  assert.equal(maskInput({ query: 'slim' }).query, 'slim');
  const out = maskOutput({ customers: [{ name: 'Ana Cruz', phone: '09171234567', address: '12 Rizal St', balance_php: 30 }] });
  assert.equal(out.customers[0].name, 'Ana Cruz', 'names stay: the log is for store staff');
  assert.notEqual(out.customers[0].phone, '09171234567');
  assert.notEqual(out.customers[0].address, '12 Rizal St');
  assert.equal(out.customers[0].balance_php, 30);
});

test('reports pick Turns by channel group', () => {
  const sqlFor = (channel) => { const params = []; const where = turnFilter({ from: 0, to: 1, channel }, params); return { where, params }; };
  assert.ok(sqlFor(null).params.some((p) => Array.isArray(p) && p.includes('sms') && !p.includes('playground')), 'default: customer channels');
  assert.ok(sqlFor('chats').params.some((p) => Array.isArray(p) && p.includes('playground') && p.includes('chat')));
  assert.deepEqual(sqlFor('tests').params.find(Array.isArray), CHANNEL_GROUPS.tests);
  const all = sqlFor('all');
  assert.equal(all.params.length, 2, 'every channel: only the range');
  assert.ok(!/channel/.test(all.where));
  assert.ok(sqlFor('playground').params.includes('playground'), 'one named channel');
});
