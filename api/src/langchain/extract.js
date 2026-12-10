// Slot extraction as its own model role (Studio v2 §3, §8). Runs only when the store picks
// an Extract model that differs from Classify; otherwise the classifier's slots stand.
// Values pass the same checks as the classifier's: declared slots only, typed values, and
// phone numbers, ids and emails only when the customer or known data said them.
import { groundSlotUpdates, normalizeSlotSchema, renderSlotDefinition, sanitizeSlotUpdates } from './slotTools.js';

export const EXTRACT_PROMPT_VERSION = 'extract-v1';

const SYSTEM = [
  'You extract slot values from a customer message for a business assistant.',
  'Return one JSON object: {"slots": {"<slot name>": <value>}}.',
  'Include only slots listed under SLOTS, and only values the customer states or clearly',
  'confirms in MESSAGE. Never guess, never copy examples, and leave out anything not said.',
  'Numbers are numbers. Return {"slots": {}} when the message gives no values.',
].join('\n');

/** The prompt for one extraction: the intent's slots, what is known, and the message. */
export function buildExtractPrompt({ userText, intentRow, slots = {}, contextLines = [] }) {
  const schema = normalizeSlotSchema(intentRow?.slot_schema);
  const known = Object.entries(slots || {}).filter(([, v]) => v != null && v !== '');
  return [
    `INTENT: ${intentRow?.name || 'unknown'}${intentRow?.description ? ` (${intentRow.description})` : ''}`,
    'SLOTS:',
    ...schema.map((slot) => `- ${renderSlotDefinition(slot)}`),
    known.length ? `KNOWN: ${known.map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join('; ')}` : 'KNOWN: none',
    ...(contextLines.length ? ['CONTEXT:', ...contextLines] : []),
    `MESSAGE: ${String(userText || '').trim()}`,
  ].join('\n');
}

/** Parses the model output; anything that is not an object of slots yields {}. */
export function parseExtractOutput(text) {
  let parsed = null;
  try { parsed = JSON.parse(String(text || '').trim()); } catch {
    const m = /\{[\s\S]*\}/.exec(String(text || ''));
    if (m) { try { parsed = JSON.parse(m[0]); } catch { parsed = null; } }
  }
  const slots = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed.slots && typeof parsed.slots === 'object' && !Array.isArray(parsed.slots) ? parsed.slots : {})
    : {};
  return Object.fromEntries(Object.entries(slots).filter(([, v]) => v != null && v !== ''));
}

/**
 * Extracts the intent's declared slots from the message.
 * @returns {{values: object, rejected: object[], trace: object}}
 */
export async function extractSlots({
  userText, intentRow, slots = {}, contextLines = [], evidence = [], modelRow = null, model = null,
  generate: generateFn = null,
}) {
  const schema = normalizeSlotSchema(intentRow?.slot_schema);
  const modelName = modelRow?.model_name || modelRow?.name || model;
  if (!schema.length || !modelName) {
    return { values: {}, rejected: [], trace: { skipped: !schema.length ? 'no_slots' : 'no_model' } };
  }
  const gen = generateFn || (await import('../ollama.js')).generate;
  const prompt = buildExtractPrompt({ userText, intentRow, slots, contextLines });
  const started = Date.now();
  let raw = '';
  let error = null;
  try {
    const res = await gen({
      model: modelName, system: SYSTEM, prompt, temperature: 0, format: 'json',
      options: { num_ctx: modelRow?.metadata?.default_params?.num_ctx },
    });
    raw = res?.text || '';
  } catch (err) {
    error = String(err?.message || err);
  }
  const sanitized = sanitizeSlotUpdates(intentRow, parseExtractOutput(raw));
  const grounded = groundSlotUpdates(sanitized.values, { userText, slots, evidence });
  return {
    values: grounded.values,
    rejected: [...sanitized.rejected, ...grounded.rejected],
    trace: {
      prompt_version: EXTRACT_PROMPT_VERSION,
      model: modelName,
      latency_ms: Date.now() - started,
      system_prompt: SYSTEM,
      user_payload: prompt,
      raw_output: raw,
      ...(error ? { error } : {}),
    },
  };
}
