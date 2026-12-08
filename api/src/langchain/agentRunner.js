// src/langchain/agentRunner.js
'use strict';

import { ChatOllama } from '@langchain/ollama';
import { config } from '../config.js';
import { ollamaOptions } from '../ollama.js';
import { SystemMessage, HumanMessage } from '@langchain/core/messages';
import { runToolLoop } from './toolLoop.js';
import { isWriteTool } from '../tools/index.js';

import { buildLangChainTools, catalogForAgent } from './toolsAdapter.js';
import { AlayonChatHistory, buildSystemMessage } from './memoryAdapter.js';


/**
 * Run one agent turn.
 * Reuses the same sessions/messages tables as the classic pipeline.
 */
export async function runAgentTurn({
  session,
  userText,
  intent,
  customerSnapshot,
  ragHints = [],
  allowedToolNames = null,
  initialToolCall = null,
  model = 'qwen2.5:7b-instruct',
  modelRow,
  temperature = 0.2,
  maxIterations = 5,
  returnTrace = true,
  writesApproved = false,
  llmOverride = null,
}) {
  const toolSession = { ...enrichToolSession(session), last_user_text: userText };
  const tools = buildLangChainTools({
    allowedNames: allowedToolNames,
    session: toolSession,
    userText,
    customerSnapshot,
  });
  const catalog = catalogForAgent(allowedToolNames);
  const resolvedModel = modelRow?.model_name || modelRow?.name || model;
  const trace = { model: resolvedModel, tool_calls: [], iterations: 0 };
  const params = modelRow?.metadata?.default_params || {};
  // If no tools, fall back to a plain LLM call
  const llm = llmOverride || new ChatOllama({
    model: resolvedModel,
    // Numeric options as numbers: Postgres NUMERIC values arrive as strings and Ollama rejects them.
    ...ollamaOptions({ numCtx: params.num_ctx, repeatPenalty: params.repeat_penalty, topK: params.top_k, topP: params.top_p }),
    baseUrl: config.ollamaBaseUrl,
    temperature: Number(params?.temperature ?? temperature),
    format: tools.length ? undefined : 'json',
  });

  const systemMessage = buildSystemMessage({
    intent,
    customerSnapshot,
    ragHints,
    session: toolSession,
    tools: catalog,
    toolRequest: initialToolCall,
    system_prompt: modelRow?.system_prompt || null
  });

  const history = new AlayonChatHistory({ sessionId: session.id, session: toolSession });
  const chatHistory = await history.getMessages();
  // The tool agent is an orchestration stage only. The canonical composer
  // always writes the final customer-facing reply after this function.
  if (!tools.length) {
    return {
      reply: '',
      toolRuns: [],
      iterations: 0,
      trace: returnTrace ? { ...trace, skipped: true, reason: 'no_allowed_tools' } : undefined,
    };
  }

  // ── Tool loop (parallel reads, one confirmed write) ─────
  const loop = await runToolLoop({
    model: llm.bindTools(tools),
    tools,
    isWrite: isWriteTool,
    messages: [new SystemMessage(systemMessage.content), ...chatHistory, new HumanMessage(userText)],
    maxIterations,
    writesApproved,
  });
  const { toolRuns } = loop;
  const result = { output: loop.finalText };

  trace.tool_calls = toolRuns.map((r) => ({ tool: r.tool, ok: r.ok }));
  trace.iterations = loop.iterations;
  trace.writes = loop.writesDone;

  return {
    reply: '',
    toolRuns,
    iterations: loop.iterations,
    trace: returnTrace ? {
      ...trace,
      raw_output: typeof result.output === 'string' ? result.output : result.output?.content || '',
    } : undefined,
  };
}

/**
 * Keep seeded slot names compatible with the canonical tool contracts. This
 * is an in-memory view for the tool agent; the durable session keeps the
 * customer-facing slot names unchanged.
 */
function enrichToolSession(session = {}) {
  const slots = { ...(session.slots || {}) };
  const phone = slots.contact_number || slots.phone_number || slots.phone || session.contact_number;
  if (phone && !slots.contact_number) slots.contact_number = phone;
  if (slots.delivery_address && !slots.address) slots.address = slots.delivery_address;
  if (slots.preferred_date && !slots.schedule) {
    slots.schedule = [slots.preferred_date, slots.preferred_time_window]
      .filter(Boolean)
      .join(' ');
  }
  if (slots.handoff_reason && !slots.reason) slots.reason = slots.handoff_reason;
  return { ...session, slots };
}
