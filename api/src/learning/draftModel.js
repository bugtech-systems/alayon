// The model call that drafts intents (Review › Draft intent, and Training turns).
// Swappable in tests with setDraftLlm().
import { config } from '../config.js';
import { one } from '../db.js';
import { generate } from '../ollama.js';
import { resolveModels } from '../langchain/models.js';
import { normalizeRuntimeSettings } from '../langchain/runtimeSettings.js';

let draftLlm = async ({ system, prompt, format = 'json' }) => {
  // The store's compose model; a store without registered models uses its default model,
  // then the server's compose model (an empty name makes Ollama answer 404).
  const settings = await one(`SELECT * FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`).catch(() => null);
  const { compose } = await resolveModels({ settings: normalizeRuntimeSettings(settings || {}, config) });
  const model = compose?.model_name || settings?.default_model || config.composeModel || config.ollama.chatModel;
  const out = await generate({ model, system, prompt, temperature: 0.2, ...(format === 'json' ? { format: 'json' } : {}), options: { num_predict: 1800 } });
  return { text: out.text, model };
};

/** The current drafting call. */
export function draftModel(req) { return draftLlm(req); }
export function setDraftLlm(fn) { draftLlm = fn; }
