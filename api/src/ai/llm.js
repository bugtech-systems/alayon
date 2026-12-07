import { ChatOllama } from '@langchain/ollama';
import { config } from '../config.js';

export function resolveModelName({ intent, settings, models }) {
  if (intent?.model_name) return intent.model_name;
  if (settings?.default_model) return settings.default_model;
    if (settings?.metadata?.classify_model) return settings?.metadata?.classify_model;
  if (settings?.default_model_id) {
    const m = models?.find(x => x.id === settings.default_model_id);
    if (m?.model_name) return m.model_name;
  }
  return config.chatModel;
}

export function buildChat({ model, temperature, maxTokens }) {
  return new ChatOllama({
    baseUrl: config.ollamaBaseUrl,
    model,
    temperature: Number(temperature ?? 0.15),
    numPredict: Number(maxTokens ?? 480),
  });
}