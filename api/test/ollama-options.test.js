// Ollama refuses numeric options sent as strings; Postgres NUMERIC columns arrive as strings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ollamaOptions } from '../src/ollama.js';

test('numeric strings become numbers and empty values are dropped', () => {
  assert.deepEqual(ollamaOptions({ temperature: '0.25', num_predict: '400', top_k: 40 }), { temperature: 0.25, num_predict: 400, top_k: 40 });
  assert.deepEqual(ollamaOptions({ temperature: null, top_p: undefined, seed: Number.NaN }), {});
  assert.deepEqual(ollamaOptions({ stop: ['\n\n'], format: 'json' }), { stop: ['\n\n'], format: 'json' });
  assert.deepEqual(ollamaOptions({ temperature: '' }), { temperature: '' });
  assert.deepEqual(ollamaOptions(undefined), {});
});
