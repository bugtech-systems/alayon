// Starter intents (src/intents/starter.js) must only name real tools, map tool arguments from
// slots they define, and link to intents in their own set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUSINESS_TYPES, GENERAL_ASSISTANT, businessIntents } from '../src/intents/starter.js';
import { languageOf } from '../src/intents/seedStore.js';
import { defaultToolsFor } from '../src/tools/defaults.js';

const toolsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/tools');
const platformSource = ['knowledge.js', 'handoff.js', 'learning.js'].map((f) => fs.readFileSync(path.join(toolsDir, f), 'utf8')).join('\n');
/** A tool the store of this business type is offered: one of its default tools, or a platform tool. */
const toolExists = (name, type) => defaultToolsFor(type).some((t) => t.name === name) || platformSource.includes(`name: '${name}'`);

test('a new store starts with only the general assistant', () => {
  assert.equal(GENERAL_ASSISTANT.name, 'alayon_general_assistant');
  assert.equal(GENERAL_ASSISTANT.tool_name, undefined, 'it answers from knowledge, it calls no main tool');
  assert.ok(GENERAL_ASSISTANT.phrasings.length >= 3);
});

test('every business type has its own set, starting with the general assistant', () => {
  assert.deepEqual(BUSINESS_TYPES.sort(), ['LAUNDRY', 'LPG_REFILLING', 'PHARMACY', 'RESTAURANT', 'RETAIL', 'SERVICES', 'WATER_REFILLING', 'WHOLESALE']);
  assert.equal(businessIntents('NO_SUCH_TYPE'), null);
  const names = Object.fromEntries(BUSINESS_TYPES.map((t) => [t, businessIntents(t).map((i) => i.name)]));
  for (const t of BUSINESS_TYPES) assert.equal(names[t][0], 'alayon_general_assistant');
  assert.ok(names.RESTAURANT.includes('menu') && names.RESTAURANT.includes('reservation'));
  assert.ok(names.PHARMACY.includes('pharmacist_question'));
  assert.ok(names.LPG_REFILLING.includes('gas_leak_safety'));
  assert.ok(names.LAUNDRY.includes('laundry_pickup') && !names.LAUNDRY.includes('order_cancel'));
  for (const t of BUSINESS_TYPES.filter((x) => x !== 'WATER_REFILLING')) {
    assert.ok(!names[t].some((n) => /water|refill_|container|galoan|subscription/.test(n)), `${t} has no water-refilling intents`);
  }
});

test('starter intents name real tools, map arguments from their own slots, and link inside the set', () => {
  for (const t of BUSINESS_TYPES) {
    const set = businessIntents(t);
    const names = new Set(set.map((i) => i.name));
    assert.equal(names.size, set.length, `${t}: intent names are unique`);
    for (const i of set) {
      assert.match(i.name, /^[a-z][a-z0-9_]{1,63}$/);
      assert.ok(i.description && i.phrasings?.length >= 3, `${t}/${i.name}: description and phrasings`);
      if (i.tool_name) assert.ok(toolExists(i.tool_name, t), `${t}/${i.name}: tool ${i.tool_name} is offered to ${t}`);
      for (const extra of i.metadata?.tool_names ?? []) assert.ok(toolExists(extra, t), `${t}/${i.name}: tool ${extra} is offered to ${t}`);
      const slots = new Set((i.slot_schema ?? []).map((s) => s.name));
      for (const s of Object.values(i.tool_payload_map ?? {})) assert.ok(slots.has(s), `${t}/${i.name}: slot ${s} is defined`);
      for (const n of i.next_intents ?? []) assert.ok(names.has(n), `${t}/${i.name}: next intent ${n} is in the set`);
      if (i.tool_name && /order_create|order_cancel|pickup_schedule|handoff/.test(i.tool_name)) assert.equal(i.confirmation_required, true, `${t}/${i.name}: writes ask first`);
    }
  }
});

test('phrasing language is guessed from Tagalog markers', () => {
  assert.equal(languageOf('Magkano po ang refill?'), 'taglish');
  assert.equal(languageOf('Where is my order?'), 'english');
});
