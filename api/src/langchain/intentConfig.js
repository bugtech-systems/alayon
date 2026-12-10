'use strict';

import { getTool, isWriteTool, runTool, toolsCatalog } from '../tools/index.js';
import { missingRequiredSlots, sanitizeSlotUpdates } from './slotTools.js';

const LEGACY_TOOL_ALIASES = Object.freeze({
  check_existing_subscriber: 'subscription.status',
  find_subscriber_by_phone: 'subscription.status',
  create_subscriber: 'subscription.create',
  record_optout: 'subscription.stop',
  create_order: 'water.order.create',
  get_order: 'water.order.status',
  cancel_order: 'water.order.cancel',
  get_account_details: 'account.summary',
  get_account_balance: 'account.outstanding',
  get_referral_code: 'referral.list',
  handoff_to_human: 'handoff.human',
});

const MAX_CONFIGURED_STEPS = 8;
const MISSING = Symbol('missing');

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

export function getIntentToolSequence(intent) {
  const metadata = metadataOf(intent);
  const raw = metadata.tool_sequence
    || metadata.tool_plan
    || intent?.tool_sequence
    || intent?.tool_plan;
  const steps = Array.isArray(raw) ? raw : Array.isArray(raw?.steps) ? raw.steps : [];
  return steps.slice(0, MAX_CONFIGURED_STEPS)
    .map((step) => {
      if (typeof step === 'string') return { tool: canonicalToolName(step), args: {} };
      if (!step || typeof step !== 'object') return null;
      return {
        ...step,
        tool: canonicalToolName(step.tool || step.name),
        args: object(step.args),
      };
    })
    .filter((step) => step?.tool);
}

export function getIntentPrimaryToolName(intent) {
  return getIntentToolSequence(intent)[0]?.tool
    || canonicalToolName(intent?.tool_name)
    || null;
}

export function getIntentToolNames(intent) {
  const metadata = metadataOf(intent);
  const names = [
    getIntentPrimaryToolName(intent),
    ...(Array.isArray(metadata.tool_names) ? metadata.tool_names : []),
    ...(Array.isArray(metadata.allowed_tools) ? metadata.allowed_tools : []),
    ...getIntentToolSequence(intent).map((step) => step.tool),
  ].map(canonicalToolName).filter(Boolean);
  const available = new Set(toolsCatalog().map((tool) => tool.name));
  return [...new Set(names)].filter((name) => available.has(name));
}

export function intentHasWriteTool(intent) {
  return getIntentToolNames(intent).some((name) => isWriteTool(name));
}

export function missingIntentToolInputs(intent, args = {}, slots = {}, {
  customer = {}, session = {}, userText = '',
} = {}) {
  const sequence = getIntentToolSequence(intent);
  if (!sequence.length) return [];
  const producedSlots = new Set(sequence.flatMap((step) =>
    Object.keys(object(step.save_slots || step.output_slots))));
  const missing = missingRequiredSlots(intent, slots).filter((slot) => !producedSlots.has(slot.name)).map((slot) => ({
    name: slot.name,
    source: 'slot',
    prompt: slot.prompt || null,
  }));
  const seen = new Set(missing.map((item) => item.name));
  const context = {
    slots: { ...slots }, steps: {}, results: [], previous: null,
    customer: customer || {}, session: session || {}, user_text: userText,
  };

  for (let index = 0; index < sequence.length; index += 1) {
    const step = sequence[index];
    const spec = getTool(step.tool);
    const stepArgs = { ...(index === 0 ? object(args) : {}), ...resolveTree(step.args, context) };
    for (const name of spec?.requires || []) {
      if (hasValue(stepArgs[name]) || hasValue(slots[name])) continue;
      const configuredValue = step.args?.[name];
      const ref = directReference(configuredValue);
      if (ref?.root === 'steps' || ref?.root === 'previous' || ref?.root === 'results') continue;
      const missingName = ref?.root === 'slots' ? ref.path.split('.')[0] : name;
      if (!seen.has(missingName)) {
        seen.add(missingName);
        missing.push({ name: missingName, source: ref?.root === 'slots' ? 'slot' : 'tool_arg' });
      }
    }
  }
  return missing;
}

/**
 * Execute a database-configured tool sequence in order. A step may read values
 * from slots, the customer/session, or a previous step's result with a value
 * such as "$slots.order_id" or "$steps.lookup.data.customer_id".
 *
 * Step results can be copied into validated intent slots using `save_slots`:
 * { order_id: "$previous.data.order_id" }.
 */
export async function runIntentToolSequence({
  intent,
  session,
  slots = {},
  initialArgs = {},
  userText = '',
  customer = null,
  customerSnapshot = null,
  contactNumber = null,
  writesApproved = false,
} = {}) {
  const configured = getIntentToolSequence(intent);
  if (!configured.length) {
    return { toolRuns: [], slots: { ...slots }, slotUpdates: {}, stopped: false };
  }

  const toolNames = new Set(getIntentToolNames(intent));
  const context = {
    slots: { ...slots },
    customer: customerSnapshot || customer || {},
    session: session || {},
    user_text: userText,
    steps: {},
    results: [],
    previous: null,
  };
  const toolRuns = [];
  const slotUpdates = {};
  let stopped = false;

  for (let index = 0; index < configured.length; index += 1) {
    const step = configured[index];
    if (!toolNames.has(step.tool) || !getTool(step.tool)) {
      toolRuns.push(failedRun(step.tool, {}, 'tool_not_allowed_for_intent', index));
      stopped = true;
      break;
    }
    if (isWriteTool(step.tool) && !writesApproved) {
      toolRuns.push(failedRun(step.tool, {}, 'confirmation_required', index));
      stopped = true;
      break;
    }

    const resolvedArgs = resolveTree(step.args, context);
    const args = {
      ...(index === 0 && step.tool === getIntentPrimaryToolName(intent) ? object(initialArgs) : {}),
      ...resolvedArgs,
    };
    const spec = getTool(step.tool);
    for (const name of spec?.requires || []) {
      if (!hasValue(args[name]) && hasValue(context.slots[name])) args[name] = context.slots[name];
    }
    const missing = (spec?.requires || []).filter((name) => !hasValue(args[name]));
    if (missing.length) {
      toolRuns.push(failedRun(step.tool, args, `missing_required_arguments:${missing.join(',')}`, index));
      stopped = true;
      break;
    }

    const started = Date.now();
    const result = await runTool(step.tool, {
      args,
      session,
      customer,
      text: userText,
      contactNumber: contactNumber || session?.contact_number || null,
    }, { session, customer, contactNumber: contactNumber || session?.contact_number || null });
    const run = {
      tool: step.tool,
      call: { name: step.tool, args },
      ok: result?.ok !== false,
      result,
      data: result?.data ?? null,
      error: result?.ok === false ? result?.message || 'tool_failed' : null,
      depth: index + 1,
      ms: Date.now() - started,
    };
    toolRuns.push(run);

    const alias = String(step.as || step.id || step.key || `step_${index + 1}`);
    context.previous = result;
    context.steps[alias] = result;
    context.results.push(result);

    const saveSlots = object(step.save_slots || step.output_slots);
    const extracted = resolveTree(saveSlots, context);
    const sanitized = sanitizeSlotUpdates(intent, extracted);
    Object.assign(context.slots, sanitized.values);
    Object.assign(slotUpdates, sanitized.values);
    run.slot_updates = sanitized.values;
    run.slot_rejections = sanitized.rejected;

    if (result?.ok === false && step.continue_on_error !== true) {
      stopped = true;
      break;
    }
  }

  return {
    toolRuns,
    slots: context.slots,
    slotUpdates,
    stopped,
    configured_steps: configured.length,
  };
}

function failedRun(tool, args, error, index) {
  const result = { ok: false, message: error, data: null };
  return {
    tool,
    call: { name: tool, args },
    ok: false,
    result,
    data: null,
    error,
    depth: index + 1,
  };
}

function resolveTree(value, context) {
  if (Array.isArray(value)) {
    return value.map((item) => resolveTree(item, context)).filter((item) => item !== MISSING);
  }
  if (value && typeof value === 'object') {
    if (typeof value.$ref === 'string') return resolveReference(value.$ref, context);
    if (typeof value.$slot === 'string') return resolveReference(`slots.${value.$slot}`, context);
    if (typeof value.$result === 'string') return resolveReference(`previous.data.${value.$result}`, context);
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      const resolved = resolveTree(item, context);
      if (resolved !== MISSING) out[key] = resolved;
    }
    return out;
  }
  if (typeof value === 'string') {
    const match = value.match(/^\$\{?([a-zA-Z_][\w.-]*)\}?$/);
    if (match) return resolveReference(match[1], context);
  }
  return value;
}

function directReference(value) {
  if (value && typeof value === 'object') {
    if (typeof value.$slot === 'string') return { root: 'slots', path: value.$slot };
    if (typeof value.$ref === 'string') return parseReference(value.$ref);
    if (typeof value.$result === 'string') return { root: 'previous', path: `data.${value.$result}` };
  }
  if (typeof value !== 'string') return null;
  const match = value.match(/^\$\{?([a-zA-Z_][\w.-]*)\}?$/);
  return match ? parseReference(match[1]) : null;
}

function parseReference(path) {
  const parts = String(path || '').replace(/^\$+/, '').split('.').filter(Boolean);
  return { root: parts[0] || null, path: parts.slice(1).join('.') };
}

function resolveReference(path, context) {
  const normalized = String(path || '').replace(/^\$+/, '').replace(/\[(\d+)\]/g, '.$1');
  const parts = normalized.split('.').filter(Boolean);
  let value = context;
  for (const part of parts) {
    if (value == null || !Object.prototype.hasOwnProperty.call(Object(value), part)) return MISSING;
    value = value[part];
  }
  return value == null || value === '' ? MISSING : value;
}

function hasValue(value) {
  return value !== undefined && value !== null && String(value).trim() !== '';
}
