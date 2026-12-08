// The store's AI server URL (ai/endpoint.js): validation, fallback, cache and probe.
// No DB, no Ollama: the loader and fetch are stubbed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { blockedAddress, validateAiUrl, aiBaseUrl, setAiUrlLoader, forgetAiUrl, probeAiUrl, DEFAULT_AI_URL } from '../src/ai/endpoint.js';

test('accepts http(s) URLs to the store machine or LAN and normalises them', async () => {
  for (const [input, url] of [
    ['http://host.docker.internal:11434/', 'http://host.docker.internal:11434'],
    ['https://ai.example.com/ollama/', 'https://ai.example.com/ollama'],
    ['  http://192.168.1.20:11434  ', 'http://192.168.1.20:11434'],
    ['http://127.0.0.1:11434', 'http://127.0.0.1:11434'],
  ]) {
    const v = await validateAiUrl(input, { resolve: false });
    assert.equal(v.ok, true, `${input}: ${v.error}`);
    assert.equal(v.url, url);
  }
});

test('refuses other schemes, credentials, queries, long URLs and metadata addresses', async () => {
  const bad = [
    '', 'not a url', 'ftp://host:21', 'file:///etc/passwd', 'javascript:alert(1)',
    'http://user:pass@host:11434', 'http://host:11434/?x=1', 'http://host:11434/#a',
    `http://host/${'a'.repeat(300)}`,
    'http://169.254.169.254/latest/meta-data', 'http://metadata.google.internal',
    'http://[fe80::1]:11434', 'http://[::ffff:169.254.169.254]', 'http://0.0.0.0:11434', 'http://[fd00:ec2::254]',
  ];
  for (const input of bad) {
    const v = await validateAiUrl(input, { resolve: false });
    assert.equal(v.ok, false, `should refuse ${input}`);
    assert.ok(v.error);
  }
  assert.equal(blockedAddress('10.0.0.5'), false);
  assert.equal(blockedAddress('169.254.10.1'), true);
});

test('a store without its own URL, or with a broken one, uses the server default', async () => {
  const stored = { a: 'http://192.168.1.50:11434/', b: null, c: 'http://169.254.169.254' };
  let reads = 0;
  setAiUrlLoader(async (t) => { reads += 1; if (t === 'down') throw new Error('db down'); return stored[t]; });
  assert.equal(await aiBaseUrl('a'), 'http://192.168.1.50:11434');
  assert.equal(await aiBaseUrl('b'), DEFAULT_AI_URL);
  assert.equal(await aiBaseUrl('c'), DEFAULT_AI_URL, 'a blocked URL in the table is ignored');
  assert.equal(await aiBaseUrl('down'), DEFAULT_AI_URL);
  assert.equal(await aiBaseUrl(null), DEFAULT_AI_URL);

  const before = reads;
  stored.a = 'http://192.168.1.60:11434';
  assert.equal(await aiBaseUrl('a'), 'http://192.168.1.50:11434', 'cached');
  assert.equal(reads, before);
  forgetAiUrl('a');
  assert.equal(await aiBaseUrl('a'), 'http://192.168.1.60:11434', 're-read after a save');
  setAiUrlLoader(null);
});

test('the connection test lists Ollama models, falls back to /health, and reports failures', async () => {
  const tags = async (u) => (u.endsWith('/api/tags')
    ? new Response(JSON.stringify({ models: [{ name: 'qwen2.5:7b-instruct', size: 1, details: { family: 'qwen2' } }] }), { status: 200 })
    : new Response('', { status: 404 }));
  const ok = await probeAiUrl('http://x', { fetchImpl: tags });
  assert.equal(ok.ok, true);
  assert.equal(ok.kind, 'ollama');
  assert.deepEqual(ok.models.map((m) => m.name), ['qwen2.5:7b-instruct']);

  const health = await probeAiUrl('http://x', { fetchImpl: async (u) => new Response('', { status: u.endsWith('/health') ? 200 : 404 }) });
  assert.equal(health.kind, 'health');

  const down = await probeAiUrl('http://x', { fetchImpl: async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } });
  assert.equal(down.ok, false);
  assert.match(down.error, /ECONNREFUSED/);

  const slow = await probeAiUrl('http://x', {
    timeoutMs: 50,
    fetchImpl: (_u, { signal }) => new Promise((_r, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))),
  });
  assert.equal(slow.ok, false);
  assert.match(slow.error, /No answer/);
});
