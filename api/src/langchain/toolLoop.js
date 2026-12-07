// src/langchain/toolLoop.js
// Hand-written tool-calling loop that replaces LangChain's deprecated
// AgentExecutor (which we had truncated to one tool call per iteration).
//
//   - read tools from one model step run in parallel
//   - write tools run one at a time, only when the turn's confirmation gate
//     approved them, and at most one write per turn
//   - every failure comes back to the model and the trace as a structured
//     error { code, message, retryable }
import { ToolMessage } from '@langchain/core/messages';

export const ToolErrorCode = Object.freeze({
  UNKNOWN_TOOL: 'unknown_tool',
  NOT_CONFIRMED: 'confirmation_required',
  WRITE_LIMIT: 'one_write_per_turn',
  UNVERIFIED_ARGS: 'unverified_arguments',
  TOOL_FAILED: 'tool_failed',
  EXCEPTION: 'tool_exception',
});

export function toolError(code, message, retryable = false) {
  return { ok: false, error: { code, message: String(message || code), retryable } };
}

function parseObservation(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return { ok: true, data: { raw: String(raw).slice(0, 2000) } }; }
}

/**
 * @param {object} p
 * @param {{ invoke(messages): Promise<any> }} p.model  chat model already bound to the tools
 * @param {Array<{ name: string, invoke(args): Promise<string|object> }>} p.tools
 * @param {(name: string) => boolean} p.isWrite
 * @param {Array} p.messages        system + history + human messages
 * @param {number} [p.maxIterations=5]
 * @param {boolean} [p.writesApproved=false]
 * @param {number} [p.maxWrites=1]
 */
export async function runToolLoop({
  model, tools, isWrite, messages, maxIterations = 5, writesApproved = false, maxWrites = 1,
}) {
  const byName = new Map(tools.map((t) => [t.name, t]));
  const convo = [...messages];
  const toolRuns = [];
  let writesDone = 0;
  let iterations = 0;
  let finalText = '';

  const callMs = new Map();
  const exec = async (call) => {
    const tool = byName.get(call.name);
    if (!tool) return toolError(ToolErrorCode.UNKNOWN_TOOL, `no tool named ${call.name} is available in this step`);
    const started = Date.now();
    try {
      return parseObservation(await tool.invoke(call.args || {}));
    } catch (e) {
      return toolError(ToolErrorCode.EXCEPTION, e?.message || e, true);
    } finally {
      callMs.set(call, Date.now() - started);
    }
  };

  while (iterations < maxIterations) {
    iterations += 1;
    // eslint-disable-next-line no-await-in-loop
    const ai = await model.invoke(convo);
    convo.push(ai);
    const calls = Array.isArray(ai?.tool_calls) ? ai.tool_calls : [];
    if (!calls.length) {
      finalText = typeof ai?.content === 'string' ? ai.content : '';
      break;
    }

    const results = new Map();
    const reads = calls.filter((c) => !isWrite(c.name));
    const writes = calls.filter((c) => isWrite(c.name));

    // eslint-disable-next-line no-await-in-loop
    const readOut = await Promise.all(reads.map(exec));
    reads.forEach((c, i) => results.set(c, readOut[i]));

    for (const c of writes) {
      let out;
      if (!writesApproved) {
        out = toolError(ToolErrorCode.NOT_CONFIRMED, 'this change needs the customer to confirm first');
      } else if (writesDone >= maxWrites) {
        out = toolError(ToolErrorCode.WRITE_LIMIT, 'only one change can be made per message');
      } else {
        // eslint-disable-next-line no-await-in-loop
        out = await exec(c);
        if (out?.ok !== false) writesDone += 1;
      }
      results.set(c, out);
    }

    // Answer every call, in the order the model asked.
    for (const c of calls) {
      const out = results.get(c);
      toolRuns.push({
        tool: c.name,
        call: { name: c.name, args: c.args || {} },
        ok: out?.ok !== false,
        data: out?.data ?? null,
        result: out,
        error: out?.ok === false ? out.error : null,
        write: isWrite(c.name),
        depth: iterations,
        ms: callMs.get(c) ?? null,
      });
      convo.push(new ToolMessage({ tool_call_id: c.id || `${c.name}_${iterations}`, name: c.name, content: JSON.stringify(out) }));
    }
  }

  return { toolRuns, iterations, finalText, writesDone };
}
