'use strict';

import { isWriteTool, toolsCatalog } from '../tools/index.js';

const LEGACY_TOOL_ALIASES = Object.freeze({
  create_order: 'order_create',
  get_order: 'order_status',
  cancel_order: 'order_cancel',
  get_account_details: 'customer_account',
  get_account_balance: 'customer_account',
});


function object(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  }
  return {};
}

function metadataOf(intent) {
  return object(intent?.metadata);
}

export function canonicalToolName(name) {
  return LEGACY_TOOL_ALIASES[name] || name || null;
}

export function getIntentPrimaryToolName(intent) {
  return canonicalToolName(intent?.tool_name) || null;
}

export function getIntentToolNames(intent) {
  const metadata = metadataOf(intent);
  const names = [
    getIntentPrimaryToolName(intent),
    ...(Array.isArray(metadata.tool_names) ? metadata.tool_names : []),
    ...(Array.isArray(metadata.allowed_tools) ? metadata.allowed_tools : []),
  ].map(canonicalToolName).filter(Boolean);
  const available = new Set(toolsCatalog().map((tool) => tool.name));
  return [...new Set(names)].filter((name) => available.has(name));
}

export function intentHasWriteTool(intent) {
  return getIntentToolNames(intent).some((name) => isWriteTool(name));
}
