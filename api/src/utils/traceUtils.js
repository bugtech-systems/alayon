// src/utils/traceUtils.js
'use strict';

const PII_KEYS = new Set([
  'phone', 'contact_number', 'contact_key', 'mobile', 'email',
  'address', 'first_name', 'last_name', 'name',
]);

export function maskValue(key, value) {
  if (value == null) return value;
  if (!PII_KEYS.has(String(key).toLowerCase())) return value;
  const s = String(value);
  if (s.length <= 2) return '*'.repeat(s.length);
  return s[0] + '*'.repeat(Math.max(1, s.length - 2)) + s.slice(-1);
}

export function maskPII(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const out = Array.isArray(obj) ? [] : {};
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === 'object') out[k] = maskPII(v);
    else if (PII_KEYS.has(String(k).toLowerCase())) out[k] = maskValue(k, v);
    else out[k] = v;
  }
  return out;
}

export function normalizeToolData(data) {
  if (data == null) return null;
  if (typeof data !== 'object') return String(data).slice(0, 500);
  const out = {};
  for (const [k, v] of Object.entries(data)) {
    if (v == null) { out[k] = v; continue; }
    if (typeof v === 'string') { out[k] = v.slice(0, 500); continue; }
    if (typeof v === 'number' || typeof v === 'boolean') { out[k] = v; continue; }
    if (Array.isArray(v)) { out[k] = v.slice(0, 20); continue; }
    if (typeof v === 'object') { out[k] = normalizeToolData(v); continue; }
    out[k] = String(v);
  }
  return out;
}

export function hasValue(v) {
  return v !== null && v !== undefined &&
    (typeof v !== 'string' || v.trim().length > 0);
}

export function normalizeOverrides(overrides = {}) {
  return {
    classify_model: overrides.classify_model || null,
    compose_model: overrides.compose_model || null,
    intent_name: overrides.intent_name || null,
    scope: overrides.scope || null,
    temperature: overrides.temperature ?? null,
    pinned_intent: !!overrides.pinned_intent,
    skip_tools: !!overrides.skip_tools,
  };
}

export function truncateTracePayload(text, limit = 8000) {
  const s = String(text || '');
  return s.length > limit ? s.slice(0, limit) + `\n…[truncated ${s.length - limit} chars]` : s;
}