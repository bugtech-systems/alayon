// src/workflow/flowRouter.js
'use strict';

export const FLOW_MODES = Object.freeze({
  OPEN: 'open',
  GUIDED: 'guided',
  STRICT: 'strict',
});

/**
 * Determine flow mode from intent row (with fallbacks).
 * Order: intent.flow_mode > intent.flow_type > scope config > open.
 */
export function resolveFlowMode({ currentIntent, scopeConfig = null } = {}) {
  const raw =
    currentIntent?.flow_mode ||
    currentIntent?.flow_type ||
    currentIntent?.metadata?.flow_mode ||
    scopeConfig?.flow_mode ||
    'open';
  const s = String(raw).trim().toLowerCase();
  if (s === FLOW_MODES.GUIDED) return FLOW_MODES.GUIDED;
  if (s === FLOW_MODES.STRICT) return FLOW_MODES.STRICT;
  return FLOW_MODES.OPEN;
}

export function resolveTurnFlowMode({ currentIntent, nothingPending, strictGrounding }) {
  if (nothingPending) return FLOW_MODES.OPEN;
  if (strictGrounding === true) return FLOW_MODES.STRICT;
  return resolveFlowMode({ currentIntent });
}

/**
 * Compute the allowed intent rows based on flow mode.
 *
 *   OPEN    → all in-scope intents plus explicit next-intent transitions.
 *   GUIDED  → current intent + its explicit next_intents + fallback.
 *   STRICT  → current intent + its explicit next_intents (immediate only).
 *             No fallback and no RAG-driven expansion.
 */
export function computeAllowedIntents({
  currentIntent,
  flowMode,
  scope,
  isEntry = false,
  allIntents = [],
  ragIntentHints = [],   // intent names observed in RAG results
  fallbackIntentName = 'help_menu',
}) {
  // At the beginning of a session the classifier must be able to choose a
  // domain from the complete active catalog. Once a domain is selected, keep
  // the allow-list scoped to that domain and its explicit transitions.
  // The caller loaded the Intents this Turn may use (live, and drafts on a learning test); a
  // retired one never routes.
  const active = allIntents.filter((i) => i?.name && (i.status ? i.status !== 'retired' : i.is_active !== false));
  const allByName = new Map(active.map((i) => [i.name, i]));
  const explicitNext = parseNextIntents(currentIntent?.next_intents)
    .map((nx) => typeof nx === 'string' ? nx : nx?.name)
    .filter(Boolean)
    .map((name) => allByName.get(name))
    .filter(Boolean);
  const inScope = isEntry
    ? active
    : active.filter((i) => i.scope === scope);
  const allowedBase = [...inScope, ...explicitNext]
    .filter((row, index, list) => list.findIndex((item) => item.name === row.name) === index);
  const byName = new Map(allowedBase.map((i) => [i.name, i]));
  const fallback = byName.get(fallbackIntentName) || null;

  const pushUnique = (arr, set, row) => {
    if (row && row.name && !set.has(row.name)) { arr.push(row); set.add(row.name); }
  };

  if (flowMode === FLOW_MODES.STRICT) {
    const out = []; const seen = new Set();
    pushUnique(out, seen, currentIntent);
    for (const nx of parseNextIntents(currentIntent?.next_intents)) {
      const name = typeof nx === 'string' ? nx : nx?.name;
      pushUnique(out, seen, byName.get(name));
    }
    return { allowed: out, mode: flowMode, expandedFrom: 'strict_immediate' };
  }

  if (flowMode === FLOW_MODES.GUIDED) {
    const out = []; const seen = new Set();
    pushUnique(out, seen, currentIntent);
    for (const nx of parseNextIntents(currentIntent?.next_intents)) {
      const name = typeof nx === 'string' ? nx : nx?.name;
      pushUnique(out, seen, byName.get(name));
    }
    pushUnique(out, seen, fallback);
    return { allowed: out, mode: flowMode, expandedFrom: 'guided_next' };
  }

  /* OPEN — start from scope rows and expand via RAG hints + next_intents. */
  const out = [...inScope];
  const seen = new Set(out.map((i) => i.name));

  for (const name of ragIntentHints) {
    const row = allByName.get(name);
    if (row && (isEntry || row.scope === scope)) pushUnique(out, seen, row);
  }
  // Also expand one hop through next_intents of currentIntent
  for (const nx of parseNextIntents(currentIntent?.next_intents)) {
    const name = typeof nx === 'string' ? nx : nx?.name;
    pushUnique(out, seen, byName.get(name));
  }
  return { allowed: out, mode: flowMode, expandedFrom: 'open_rag_and_next' };
}

function parseNextIntents(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }
  return [];
}
