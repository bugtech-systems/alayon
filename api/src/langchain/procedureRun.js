// Following a typed procedure step by step (Studio v2 §6.1).
//
// A procedure whose steps say what they do (ask, tool, confirm, branch, respond) drives the
// turn instead of only guiding the prompt:
//   plan     walkProcedure() finds the first step the turn cannot pass: an ask for a missing
//            slot becomes the question, a confirm step makes the turn ask yes/no first.
//   process  runProcedure() calls the tool steps in order, following branches and
//            on_success / on_failure, and stops at a confirm step until the customer said yes.
// A procedure with no typed step keeps working as before: its steps are only shown to the
// models. Pure apart from the runTool callback, so it is tested without a database.
import { parseCondition } from '../memory/schemas.js';

const MAX_VISITS = 60;

const has = (v) => v !== undefined && v !== null && !(typeof v === 'string' && !v.trim())
  && !(Array.isArray(v) && !v.length);

/** True when at least one step says what it does. */
export function isTypedProcedure(proc) {
  return Boolean(proc?.steps?.some((s) => s?.action));
}

/** The action of a step in a typed procedure; an untyped step there is a respond note. */
export function stepAction(step) {
  return step?.action || (step?.tool ? 'tool' : 'respond');
}

/** Tool names the procedure's tool steps call. */
export function procedureTools(proc) {
  return [...new Set((proc?.steps || []).filter((s) => stepAction(s) === 'tool' && s.tool).map((s) => s.tool))];
}

/** Read "slots.x", "customer.x" or "tool.<name>.<field>" from the turn's values. */
export function readPath(path, ctx = {}) {
  const p = String(path || '');
  const dig = (obj, keys) => keys.reduce((o, k) => (o == null ? undefined : o[k]), obj);
  if (p.startsWith('slots.')) return dig(ctx.slots || {}, p.slice(6).split('.'));
  if (p.startsWith('customer.')) return dig(ctx.customer || {}, p.slice(9).split('.'));
  if (p.startsWith('tool.')) {
    const rest = p.slice(5);
    // Tool names hold dots (water.order.create): take the longest name that ran.
    const names = Object.keys(ctx.tools || {}).filter((n) => rest === n || rest.startsWith(`${n}.`)).sort((a, b) => b.length - a.length);
    if (!names.length) return undefined;
    const run = ctx.tools[names[0]];
    const keys = rest.slice(names[0].length + 1).split('.').filter(Boolean);
    if (!keys.length) return run?.ok !== false;
    if (keys[0] === 'ok') return run?.ok !== false;
    const fromData = dig(run?.data ?? run?.result?.data ?? {}, keys);
    return fromData !== undefined ? fromData : dig(run?.result ?? {}, keys);
  }
  return undefined;
}

/** Evaluate a branch condition. A condition that does not parse is false. */
export function evalCondition(expr, ctx = {}) {
  const groups = parseCondition(expr);
  if (!groups) return false;
  const term = ({ not, path, op, value }) => {
    const v = readPath(path, ctx);
    let out;
    if (!op) out = has(v) && v !== false;
    else {
      const num = (x) => (typeof x === 'number' ? x : Number(x));
      switch (op) {
        case '==': out = typeof value === 'number' ? num(v) === value : String(v ?? '').toLowerCase() === String(value ?? '').toLowerCase(); break;
        case '!=': out = typeof value === 'number' ? num(v) !== value : String(v ?? '').toLowerCase() !== String(value ?? '').toLowerCase(); break;
        case '>': out = num(v) > num(value); break;
        case '<': out = num(v) < num(value); break;
        case '>=': out = num(v) >= num(value); break;
        case '<=': out = num(v) <= num(value); break;
        default: out = false;
      }
    }
    return not ? !out : out;
  };
  return groups.some((and) => and.every(term));
}

/**
 * Walk the procedure from step 1 with what the turn knows, and return where it stops.
 * @param {object} proc  typed procedure record
 * @param {object} ctx   { slots, customer, tools: { [toolName]: run }, confirmed }
 * @returns {{ path: number[], stop: { kind: 'ask'|'confirm'|'tool'|'done'|'loop', step?: number, slot?: string, tool?: string },
 *             notes: string[], next_intent: string|null }}
 */
export function walkProcedure(proc, ctx = {}) {
  const steps = proc?.steps || [];
  const path = [];
  const notes = [];
  let nextIntent = null;
  let i = 0;
  for (let visits = 0; visits < MAX_VISITS; visits += 1) {
    if (i < 0 || i >= steps.length) return { path, stop: { kind: 'done' }, notes, next_intent: nextIntent };
    const s = steps[i];
    const no = i + 1;
    path.push(no);
    if (s.next_intent) nextIntent = s.next_intent;
    switch (stepAction(s)) {
      case 'ask':
        if (!has(ctx.slots?.[s.slot])) return { path, stop: { kind: 'ask', step: no, slot: s.slot }, notes, next_intent: nextIntent };
        i += 1;
        break;
      case 'confirm':
        if (!ctx.confirmed) return { path, stop: { kind: 'confirm', step: no }, notes, next_intent: nextIntent };
        i += 1;
        break;
      case 'branch':
        i = evalCondition(s.when, ctx) && s.goto ? s.goto - 1 : i + 1;
        break;
      case 'tool': {
        const run = ctx.tools?.[s.tool];
        if (!run) return { path, stop: { kind: 'tool', step: no, tool: s.tool }, notes, next_intent: nextIntent };
        if (run.ok === false) {
          if (s.on_failure) { i = s.on_failure - 1; break; }
          return { path, stop: { kind: 'done', failed: s.tool }, notes, next_intent: nextIntent };
        }
        i = s.on_success ? s.on_success - 1 : i + 1;
        break;
      }
      default:
        if (s.instruction) notes.push(s.instruction);
        i += 1;
    }
  }
  return { path, stop: { kind: 'loop' }, notes, next_intent: nextIntent };
}

const PLACEHOLDER = /\{\{\s*((?:slots|tool|customer)\.[a-z0-9_.]+)\s*\}\}/gi;

/** A step's arguments from its args_map: "{{slots.quantity}}" alone keeps the value's type. */
export function resolveStepArgs(argsMap = {}, ctx = {}) {
  const out = {};
  for (const [name, raw] of Object.entries(argsMap || {})) {
    if (typeof raw !== 'string') { out[name] = raw; continue; }
    const whole = /^\{\{\s*((?:slots|tool|customer)\.[a-z0-9_.]+)\s*\}\}$/i.exec(raw.trim());
    const value = whole
      ? readPath(whole[1].toLowerCase(), ctx)
      : raw.replace(PLACEHOLDER, (_, path) => { const v = readPath(path.toLowerCase(), ctx); return v == null ? '' : String(v); });
    if (has(value)) out[name] = value;
  }
  return out;
}

/**
 * Run the procedure's tool steps for this turn.
 * @param {object} p
 * @param {object} p.procedure
 * @param {object} p.slots
 * @param {object} [p.customer]
 * @param {boolean} p.confirmed           the customer said yes to this action
 * @param {(name:string)=>({write?:boolean, requires?:string[]}|null)} p.toolSpec
 * @param {(name:string, args:object)=>Promise<object>} p.callTool   returns the tool's result
 * @returns {Promise<{ toolRuns: object[], walk: object }>}
 */
export async function runProcedure({ procedure, slots = {}, customer = {}, confirmed = false, toolSpec, callTool }) {
  const tools = {};
  const toolRuns = [];
  const ctx = { slots: { ...slots }, customer, tools, confirmed };
  let walk = walkProcedure(procedure, ctx);
  for (let n = 0; n < 12 && walk.stop.kind === 'tool'; n += 1) {
    const step = procedure.steps[walk.stop.step - 1];
    const spec = toolSpec(step.tool);
    const args = resolveStepArgs(step.args_map, ctx);
    for (const name of spec?.requires || []) {
      if (!has(args[name]) && has(ctx.slots[name])) args[name] = ctx.slots[name];
    }
    let run;
    if (!spec) run = { tool: step.tool, call: { name: step.tool, args }, ok: false, error: 'unknown_tool', depth: n + 1, ms: 0 };
    else if (spec.write && !confirmed) {
      // Defense in depth: a write needs a yes even when the procedure has no confirm step.
      run = { tool: step.tool, call: { name: step.tool, args }, ok: false, error: 'confirmation_required', depth: n + 1, ms: 0 };
      toolRuns.push({ ...run, step: step.no || walk.stop.step });
      return { toolRuns, walk: { ...walk, stop: { kind: 'confirm', step: walk.stop.step } } };
    } else {
      const started = Date.now();
      const result = await callTool(step.tool, args);
      run = {
        tool: step.tool, call: { name: step.tool, args }, ok: result?.ok !== false, result, data: result?.data ?? null,
        error: result?.ok === false ? result?.message || 'tool_failed' : null, depth: n + 1, ms: Date.now() - started,
        write: Boolean(spec.write),
      };
    }
    run.step = step.no || walk.stop.step;
    toolRuns.push(run);
    tools[step.tool] = run;
    walk = walkProcedure(procedure, ctx);
  }
  return { toolRuns, walk };
}
