'use strict';

import { runTool, getTool } from './index.js';

const STEP_REF_RE = /^\$([a-zA-Z0-9_]+)\.(.+)$/;

function collectDeps(value, out = new Set()) {
  if (typeof value === 'string') {
    const m = value.match(STEP_REF_RE);
    if (m) out.add(m[1]);
    return out;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectDeps(v, out);
    return out;
  }
  if (value && typeof value === 'object') {
    if ('$literal' in value || '$slot' in value) return out;
    for (const v of Object.values(value)) collectDeps(v, out);
  }
  return out;
}

function resolveArg(value, { slots, results }) {
  if (typeof value === 'string') {
    if (value.startsWith('$') && !value.includes('.')) return slots?.[value.slice(1)];
    const m = value.match(STEP_REF_RE);
    if (m) {
      const [, alias, path] = m;
      return path.split('.').reduce((o, k) => (o == null ? o : o[k]), results[alias]);
    }
    // Intent payload maps commonly use the slot name directly, e.g.
    // { contact_number: "contact_number" }. Resolve that convention from
    // the current slot bag before treating the value as a literal.
    if (slots && Object.prototype.hasOwnProperty.call(slots, value)) {
      return slots[value];
    }
    return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, path) =>
      path.split('.').reduce((o, k) => (o == null ? o : o[k]), slots) ?? ''
    );
  }
  if (Array.isArray(value)) return value.map((v) => resolveArg(v, { slots, results }));
  if (value && typeof value === 'object') {
    if ('$literal' in value) return value.$literal;
    if ('$slot' in value) return slots?.[value.$slot];
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = resolveArg(v, { slots, results });
    return out;
  }
  return value;
}

export function parsePlan(intent) {
  if (!intent) return null;
  const meta = intent.metadata || {};
  if (Array.isArray(meta.tool_plan) && meta.tool_plan.length) return meta.tool_plan;
  if (intent.tool_name) {
    return [{
      tool: intent.tool_name,
      args: meta.tool_payload_map || intent.tool_payload_map || {},
      as: 'primary',
    }];
  }
  return null;
}

export async function executePlan(plan, ctx) {
  if (!Array.isArray(plan) || !plan.length) {
    return { ok: true, message: '', data: {}, results: {}, tool_runs: [] };
  }

  const steps = plan.map((s, i) => ({
    ...s,
    id: s.as || `step${i}`,
    deps: [...collectDeps(s.args || {})],
  }));

  const ids = new Set(steps.map((s) => s.id));
  for (const s of steps) {
    for (const d of s.deps) {
      if (!ids.has(d)) throw new Error(`tool_plan: step "${s.id}" depends on unknown step "${d}"`);
    }
    if (!getTool(s.tool)) {
      return {
        ok: false, message: `Unknown tool: ${s.tool}`, data: null, results: {},
        tool_runs: [{ id: s.id, tool: s.tool, args: s.args || {}, ok: false, error: 'unknown_tool' }],
      };
    }
  }

  const byId = new Map(steps.map((s) => [s.id, s]));
  const remaining = new Set(ids);
  const done = new Set();
  const waves = [];

  while (remaining.size) {
    const wave = [...remaining].filter((idId) => byId.get(idId).deps.every((d) => done.has(d)));
    if (!wave.length) throw new Error('tool_plan: circular dependency detected');
    waves.push(wave.map((idId) => byId.get(idId)));
    wave.forEach((idId) => { remaining.delete(idId); done.add(idId); });
  }

  const results = {};
  const toolRuns = [];
  
  for (const wave of waves) {
    const settled = await Promise.all(
      wave.map(async (step) => {
        const failedDependency = step.deps.find((dep) => results[dep]?.ok === false);
        if (failedDependency) return { result: {
          ok: false, message: `Skipped because prerequisite step "${failedDependency}" failed.`, data: null,
        }, run: { id: step.id, tool: step.tool, args: {}, ok: false, error: 'dependency_failed', skipped: true } };
        const args = resolveArg(step.args || {}, { slots: ctx.slots, results });
        const startedAt = Date.now();
        const result = await runTool(step.tool, args, {
          session: ctx.session, customer: ctx.customer, contactNumber: ctx.contactNumber,
        });
        return { result, run: {
          id: step.id, tool: step.tool, args, ok: result?.ok !== false,
          latency_ms: Date.now() - startedAt, result,
        } };
      })
    );
    wave.forEach((step, i) => {
      results[step.id] = settled[i].result;
      toolRuns.push(settled[i].run);
    });
  }

  if (steps.length === 1) {
    const r = results[steps[0].id];
    return { ok: r.ok, message: r.message, data: r.data, results, tool_runs: toolRuns };
  }

  const allOk = Object.values(results).every((r) => r.ok);
  return {
    ok: allOk,
    message: Object.values(results).map((r) => r.message).filter(Boolean).join(' '),
    data: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.data])),
    results,
    tool_runs: toolRuns,
  };
}


function mapSlotsToArgs(intent, slots, phone, customer) {
  const args = { ...slots };
  const payloadMap = intent?.tool_payload_map || {};
  for (const [k, v] of Object.entries(payloadMap)) {
    if (typeof v === 'string' && v.startsWith('$')) {
      const ref = v.slice(1);
      if (ref === 'phone') args[k] = phone;
      else if (ref === 'customer_id') args[k] = customer?.id;
      else if (slots[ref] !== undefined) args[k] = slots[ref];
    }
  }
  if (!args.contact_number && phone) args.contact_number = phone;
  return args;
}
