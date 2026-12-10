// The agent profile (Studio v2 §9): choices, the settings they drive, inference for stores
// that never saved one, and the persona line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeProfile, personaLine, profileFromSettings, profileSettings, profileStyle, PROFILE_DEFAULTS } from '../src/langchain/agentProfile.js';
import { normalizeRuntimeSettings } from '../src/langchain/runtimeSettings.js';

test('unknown values fall back to the defaults and text is trimmed', () => {
  const p = normalizeProfile({ tone: 'loud', length: 'short', name: '  Kusina  ', role: 'x'.repeat(300), notes: 7 });
  assert.equal(p.tone, PROFILE_DEFAULTS.tone);
  assert.equal(p.length, 'short');
  assert.equal(p.name, 'Kusina');
  assert.equal(p.role.length, 120);
  assert.equal(p.notes, '7');
  assert.deepEqual(normalizeProfile(null), { ...PROFILE_DEFAULTS });
});

test('each choice drives the numbers in the spec', () => {
  assert.deepEqual(
    { ...profileSettings({ creativity: 'precise', length: 'short', understanding: 'strict' }), response_style: undefined },
    { temperature: 0, max_response_length: 240, confidence_threshold: 0.55, ambiguity_gap: 0.08, rag_min_score: 0.4, response_style: undefined },
  );
  const balanced = profileSettings({});
  assert.equal(balanced.temperature, 0.3);
  assert.equal(balanced.max_response_length, 480);
  assert.equal(balanced.confidence_threshold, 0.35);
  const loose = profileSettings({ creativity: 'expressive', length: 'detailed', understanding: 'exploratory' });
  assert.deepEqual([loose.temperature, loose.max_response_length, loose.confidence_threshold, loose.ambiguity_gap], [0.7, 900, 0.25, 0.02]);
});

test('tone, language, length and notes become the style instruction', () => {
  const style = profileStyle({ tone: 'formal', language: 'english', length: 'short', notes: 'Never mention competitors.' });
  assert.match(style, /^Polite and formal/);
  assert.match(style, /Reply in English\./);
  assert.match(style, /One or two sentences\./);
  assert.match(style, /Never mention competitors\.$/);
});

test('a store that never saved a profile gets one read off its numbers', () => {
  const { profile, inferred } = profileFromSettings({ temperature: 0.65, max_response_length: 260, confidence_threshold: 0.5, response_style: 'Always say salamat.' });
  assert.equal(inferred, true);
  assert.deepEqual([profile.creativity, profile.length, profile.understanding], ['expressive', 'short', 'strict']);
  assert.equal(profile.notes, 'Always say salamat.');
  assert.equal(profile.when_unsure, 'handoff', 'the old behavior: hand off when unsure');
  assert.equal(profileFromSettings({ response_style: 'taglish' }).profile.notes, '', 'the old default key is not an instruction');
  const saved = profileFromSettings({ metadata: { profile: { tone: 'neutral', when_unsure: 'ask' } } });
  assert.equal(saved.inferred, false);
  assert.equal(saved.profile.when_unsure, 'ask');
});

test('the persona line names the agent and its role', () => {
  assert.equal(personaLine({ name: 'Kusina', role: 'the order assistant of Demo Kitchen' }), 'You are "Kusina", the order assistant of Demo Kitchen.');
  assert.equal(personaLine({ role: 'a helper' }), 'You are the assistant, a helper.');
  assert.equal(personaLine({}), null);
});

test('runtime settings carry the profile, when-unsure and the agent model', () => {
  const s = normalizeRuntimeSettings({ metadata: { profile: { when_unsure: 'fallback', name: 'A' }, agent_model: 'tools-model' } });
  assert.equal(s.when_unsure, 'fallback');
  assert.equal(s.profile.name, 'A');
  assert.equal(s.agent_model, 'tools-model');
  assert.equal(normalizeRuntimeSettings({}).when_unsure, 'handoff');
});
