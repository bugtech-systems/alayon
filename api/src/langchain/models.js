// src/workflow/models.js
'use strict';

import { one } from '../db.js';
import { config } from '../config.js';

/**
 * Load a model row from ai_models.
 *
 * Resolution order:
 *   1. If `name` is provided and matches an active, non-deleted row -> return it.
 *   2. Otherwise, fall back to the row flagged `is_default = TRUE`.
 *   3. Returns null if nothing matches.
 */
export async function loadModel({ name = null } = {}) {
  if (name) {
    const row = await one(
      `SELECT * FROM ai_models
        WHERE name = $1
          AND is_active = TRUE
          AND deleted_at IS NULL
        LIMIT 1`,
      [name],
    );
    if (row) return row;
  }

  // Fallback: the default model.
  const fallback = await one(
    `SELECT * FROM ai_models
      WHERE is_default = TRUE
        AND is_active = TRUE
        AND deleted_at IS NULL
      ORDER BY created_at DESC
      LIMIT 1`,
  );

  return fallback || null;
}

export async function loadModelRow({ name = null, kind = null } = {}) {
  if (name) {
    const row = await one(
      `SELECT * FROM ai_models
        WHERE name = $1 AND is_active = TRUE AND deleted_at IS NULL
        LIMIT 1`,
      [name],
    );
    if (row) return row;
  }
  if (kind) {
    return one(
      `SELECT * FROM ai_models
        WHERE is_active = TRUE AND deleted_at IS NULL
          AND (metadata->>'stage' = $1 OR metadata->>'role' = $1)
        ORDER BY is_default DESC, updated_at DESC, name ASC
        LIMIT 1`,
      [kind],
    );
  }
  return null;
}




/**
 * Given an intent row, pick the classify + compose model names.
 * Priority: intent.metadata.classify_model_name / compose_model_name
 *        -> fallback (provided by caller / config)
 */
export function resolveModelNames(intent, config = {}) {
  const meta = intent?.metadata || {};
  return {
    classify: meta.classify_model_name || config.classifyModel || null,
    compose:  meta.compose_model_name  || config.composeModel  || null,
    fallback: meta.fallback_model_name || config.fallbackModel || null,
  };
}

/**
 * Resolve the three model objects the pipeline needs:
 *   classify → intent/slot/tool selection (low temp)
 *   compose  → reply generation (medium temp)
 *   fallback → deterministic / no-LLM path (optional)
 *
 * Each is a full ai_models row so callers can read
 * .model_name, .temperature, .system_prompt, .metadata, etc.
 */
export async function resolveModels({ intent, overrides = {}, settings = {}, config: suppliedConfig = config } = {}) {
  const meta = intent?.metadata || {};
  const defaultName = overrides.model || settings.default_model || settings.defaultModel || suppliedConfig.chatModel;

  // Every configured name, most specific first. A name with no ai_models row (an intent
  // pointing at "alayon-compose-containers" that was never registered) must not reach
  // Ollama as a raw model id: skip it and keep looking, so the registered alias wins.
  // The store's own pick for a role (Models and tools, Studio v2 §8) beats an intent's model:
  // per-intent models are a legacy override that applies only where the store picked none.
  // settings.classify_model is never empty after normalizing, so the pick is read from metadata.
  const meta0 = settings?.metadata && typeof settings.metadata === 'object' ? settings.metadata : {};
  const candidates = {
    classify: [
      overrides.classify_model, overrides.classifyModel,
      meta0.classify_model,
      intent?.classify_model, intent?.classify_model_name, meta.classify_model_name, meta.classify_model, intent?.model_name,
      settings.classify_model, settings.classifyModel, suppliedConfig.classifyModel, defaultName,
    ],
    compose: [
      overrides.compose_model, overrides.composeModel,
      meta0.compose_model,
      intent?.compose_model, intent?.compose_model_name, meta.compose_model_name, meta.compose_model, intent?.model_name,
      settings.compose_model, settings.composeModel, suppliedConfig.composeModel, defaultName,
    ],
    fallback: [
      overrides.fallback_model, overrides.fallbackModel,
      intent?.fallback_model, intent?.fallback_model_name, meta.fallback_model_name, meta.fallback_model,
      settings.fallback_model_id, settings.fallbackModel, suppliedConfig.fallbackModel,
    ],
  };

  // Extract has no default of its own: with none configured the classifier extracts.
  const extractNames = [overrides.extract_model, overrides.extractModel, settings.extract_model, settings.extractModel];
  // Agent (the tool-calling loop): with none configured the compose model runs it, as before.
  const agentNames = [overrides.agent_model, overrides.agentModel, settings.agent_model, settings.agentModel];

  const [classify, compose, fallback, extract, agent] = await Promise.all([
    firstModelRow(candidates.classify, 'classify'),
    firstModelRow(candidates.compose, 'compose'),
    firstModelRow(candidates.fallback, null),
    extractNames.some(Boolean) ? firstModelRow(extractNames, null) : null,
    agentNames.some(Boolean) ? firstModelRow(agentNames, null) : null,
  ]);

  return { classify, compose, fallback: fallback || classify, extract: extract || null, agent: agent || null };
}

async function firstModelRow(names, kind) {
  const seen = new Set();
  for (const name of names) {
    if (!name || typeof name !== 'string' || seen.has(name)) continue;
    seen.add(name);
    const row = await loadModelRow({ name });
    if (row) return row;
  }
  return kind ? loadModelRow({ kind }) : null;
}
