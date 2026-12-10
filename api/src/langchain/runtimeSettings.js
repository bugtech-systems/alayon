'use strict';
import { profileFromSettings } from './agentProfile.js';

/*
 * ai_settings is user-editable and older installations contain a mixture of
 * snake_case columns and metadata aliases. Normalize it once at the pipeline
 * boundary so every stage uses the same defaults.
 */
export function normalizeRuntimeSettings(raw = {}, rootConfig = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const metadata = asObject(source.metadata);
  const number = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  };
  const integer = (value, fallback) => Math.max(0, Math.trunc(number(value, fallback)));

  const defaultModel = first(source.default_model, metadata.default_model,
    source.default_model_id, rootConfig.chatModel, 'qwen2.5:7b-instruct');
  const classifyModel = first(source.classify_model, metadata.classify_model,
    source.fallback_model_id, metadata.fallback_model_id,
    rootConfig.classifyModel, defaultModel);
  // Unset: the classifier extracts slots itself (Studio v2 §8, Extract falls back to Classify).
  const extractModel = first(source.extract_model, metadata.extract_model) || null;
  const composeModel = first(source.compose_model, metadata.compose_model,
    defaultModel, rootConfig.composeModel, rootConfig.chatModel);
  const fallbackModel = first(source.fallback_model_id, metadata.fallback_model_id,
    classifyModel, rootConfig.fallbackModel, defaultModel);

  const out = {
    ...source,
    metadata,
    enabled: source.enabled !== false,
    default_model: defaultModel,
    defaultModel,
    classify_model: classifyModel,
    classifyModel,
    extract_model: extractModel,
    extractModel,
    compose_model: composeModel,
    composeModel,
    fallback_model_id: fallbackModel,
    fallbackModel,
    embed_model: first(source.embed_model, metadata.embed_model, rootConfig.embedModel),
    embedModel: first(source.embed_model, metadata.embed_model, rootConfig.embedModel),
    temperature: number(source.temperature, number(rootConfig.temperature, 0.15)),
    confidence_threshold: number(source.confidence_threshold, 0.35),
    confidenceThreshold: number(source.confidence_threshold, 0.35),
    ambiguity_gap: number(source.ambiguity_gap, 0.04),
    ambiguityGap: number(source.ambiguity_gap, 0.04),
    rag_neighbors: integer(source.rag_neighbors, rootConfig.rag?.neighbors ?? 6),
    ragNeighbors: integer(source.rag_neighbors, rootConfig.rag?.neighbors ?? 6),
    rag_examples: integer(source.rag_examples, rootConfig.rag?.structuredLimit ?? 4),
    ragExamples: integer(source.rag_examples, rootConfig.rag?.structuredLimit ?? 4),
    rag_min_score: number(source.rag_min_score, rootConfig.rag?.minScore ?? 0.3),
    ragMinScore: number(source.rag_min_score, rootConfig.rag?.minScore ?? 0.3),
    max_response_length: integer(source.max_response_length, 480),
    maxResponseLength: integer(source.max_response_length, 480),
    response_style: source.response_style || 'taglish',
    fallback_message: source.fallback_message ||
      'Sorry, I\'m not sure how to help with that. Let me connect you with a human.',
    // The agent profile (§9): persona for the reply prompt and what to do when unsure.
    profile: profileFromSettings(source).profile,
    when_unsure: profileFromSettings(source).profile.when_unsure,
    agent_model: first(source.agent_model, metadata.agent_model) || null,
    agentModel: first(source.agent_model, metadata.agent_model) || null,
    slots: Array.isArray(source.slots) ? source.slots : [],
    kinds: Array.isArray(source.kinds) ? source.kinds : [],
  };
  return out;
}

function first(...values) {
  return values.find((value) => value !== undefined && value !== null && String(value).trim() !== '') || null;
}

function asObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  }
  return {};
}

