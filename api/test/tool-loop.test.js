import test from 'node:test';
import assert from 'node:assert/strict';
import { AIMessage } from '@langchain/core/messages';
import { runToolLoop, ToolErrorCode } from '../src/langchain/toolLoop.js';

// A scripted "model": returns the given AI messages in order.
const scripted = (...steps) => {
  let i = 0;
  const seen = [];
  return { seen, invoke: async (msgs) => { seen.push(msgs.length); return steps[i++] || new AIMessage('done'); } };
};
const call = (name, args = {}, id = `${name}_${Math.random()}`) => ({ name, args, id, type: 'tool_call' });
const isWrite = (n) => n.startsWith('write.');

function fakeTools(log, { delay = 30 } = {}) {
  let active = 0;
  const mk = (name, fn) => ({
    name,
    invoke: async (args) => {
      active += 1; log.push({ name, start: Date.now(), activeAtStart: active });
      await new Promise((r) => setTimeout(r, delay));
      active -= 1;
      if (fn) return fn(args);
      return JSON.stringify({ ok: true, data: { name, args } });
    },
  });
  return [
    mk('read.a'), mk('read.b'), mk('read.c'),
    mk('write.order'), mk('write.pay'),
    mk('read.boom', () => { throw new Error('db down'); }),
  ];
}

test('reads in one step run in parallel', async () => {
  const log = [];
  const model = scripted(new AIMessage({ content: '', tool_calls: [call('read.a'), call('read.b'), call('read.c')] }));
  const out = await runToolLoop({ model, tools: fakeTools(log), isWrite, messages: [] });
  assert.equal(out.toolRuns.length, 3);
  assert.equal(Math.max(...log.map((l) => l.activeAtStart)), 3, 'all three reads overlapped');
});

test('writes are refused until the turn is confirmed', async () => {
  const log = [];
  const model = scripted(new AIMessage({ content: '', tool_calls: [call('write.order', { qty: 2 })] }));
  const out = await runToolLoop({ model, tools: fakeTools(log), isWrite, messages: [], writesApproved: false });
  assert.equal(log.length, 0, 'write tool never ran');
  assert.equal(out.toolRuns[0].error.code, ToolErrorCode.NOT_CONFIRMED);
});

test('confirmed: one write runs, a second write in the same turn is refused', async () => {
  const log = [];
  const model = scripted(new AIMessage({ content: '', tool_calls: [call('write.order'), call('write.pay')] }));
  const out = await runToolLoop({ model, tools: fakeTools(log), isWrite, messages: [], writesApproved: true });
  assert.deepEqual(log.map((l) => l.name), ['write.order']);
  assert.equal(out.toolRuns[1].error.code, ToolErrorCode.WRITE_LIMIT);
  assert.equal(out.writesDone, 1);
});

test('reads and a write in one step: reads first in parallel, then the write alone', async () => {
  const log = [];
  const model = scripted(new AIMessage({ content: '', tool_calls: [call('write.order'), call('read.a'), call('read.b')] }));
  await runToolLoop({ model, tools: fakeTools(log), isWrite, messages: [], writesApproved: true });
  const w = log.find((l) => l.name === 'write.order');
  assert.equal(w.activeAtStart, 1, 'write ran with nothing else in flight');
  assert.ok(log.filter((l) => l.name.startsWith('read.')).every((r) => r.start <= w.start));
});

test('exceptions and unknown tools come back as structured errors', async () => {
  const log = [];
  const model = scripted(new AIMessage({ content: '', tool_calls: [call('read.boom'), call('nope')] }));
  const out = await runToolLoop({ model, tools: fakeTools(log), isWrite, messages: [] });
  assert.deepEqual(out.toolRuns[0].error, { code: ToolErrorCode.EXCEPTION, message: 'db down', retryable: true });
  assert.equal(out.toolRuns[1].error.code, ToolErrorCode.UNKNOWN_TOOL);
});

test('the model sees every tool result before its next step, and the loop stops', async () => {
  const log = [];
  const model = scripted(
    new AIMessage({ content: '', tool_calls: [call('read.a'), call('read.b')] }),
    new AIMessage('Ready na po ang order ninyo.'),
  );
  const out = await runToolLoop({ model, tools: fakeTools(log), isWrite, messages: [] });
  assert.equal(out.iterations, 2);
  assert.equal(out.finalText, 'Ready na po ang order ninyo.');
  // step 1 saw 0 messages; step 2 saw ai + 2 tool messages
  assert.deepEqual(model.seen, [0, 3]);
});

test('maxIterations caps a model that never stops calling tools', async () => {
  const log = [];
  const loopy = { invoke: async () => new AIMessage({ content: '', tool_calls: [call('read.a')] }) };
  const out = await runToolLoop({ model: loopy, tools: fakeTools(log, { delay: 1 }), isWrite, messages: [], maxIterations: 3 });
  assert.equal(out.iterations, 3);
});
