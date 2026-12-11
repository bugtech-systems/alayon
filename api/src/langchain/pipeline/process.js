// Pipeline stage: process. Moved verbatim from runAgentChat (Studio v2 phase 3).
import { composerContextSections } from '../turnContext.js';
import { LEARNING_TOOLS } from '../../tools/learning.js';
import { id } from '../../utils/ids.js';
import { getTool, runTool } from '../../tools/index.js';
import { runAgentTurn } from '../agentRunner.js';
import { getIntentPrimaryToolName } from '../intentConfig.js';
import { ledgerOf } from './support.js';
import { activeProcedure } from '../../memory/store.js';
import { isTypedProcedure, runProcedure } from '../procedureRun.js';

/**
 * Process: run the intent's tools (its Procedure's steps, a direct call or the agent loop),
 * or the read-only preview before a confirmation question.
 */
export async function processTurn(state) {
  // A read tool that declares cache_ttl_s is answered from a result the ledger kept, while fresh.
  const callRead = async (name, args, call) => {
    const spec = getTool(name);
    const ttlMs = Number(spec?.cache_ttl_s || 0) * 1000;
    const kept = !spec?.write && ttlMs > 0 ? ledgerOf(state).freshResult(name, args || {}, ttlMs) : null;
    return kept ? { ok: true, data: kept.data, cached: true, message: 'reused a fresh result' } : call();
  };
  let { sessionId, contactNumber, userText, overrides, returnTrace, timings, trace, session, snapshot, customer, cls, resolvedIntentRow, mergedSlots, turnCtx, settings, t, resolved, injection, offScope, composeModel, ragResult, pendingDecision, confirmationApproved, needsConfirmation, effectiveAction, allowedToolNames, procedure, agentResult, toolReady, configuredToolSequence, toolRuns } = state;
  try {
    // The Agent role runs the tool-calling loop; without one, the compose model does (§8).
    const loopModel = state.models?.agent || composeModel;
    /* ── 14. Tool agent run (never the final reply) ── */
    // The intent is settled: its active procedure (Memory → Procedures) guides the agent
    // and compose. A missing table or a read error only means no procedure this turn.
    // Plan already read it for this intent (typed procedures shape the plan).
    if (!(procedure && procedure.intent === resolvedIntentRow?.name)) {
      procedure = resolvedIntentRow?.name
        ? await activeProcedure(resolvedIntentRow.name).catch(() => null)
        : null;
    }
    trace.stages.procedure = procedure ? { id: procedure.id, intent: procedure.intent, version: procedure.version, steps: procedure.steps.length, typed: isTypedProcedure(procedure) } : null;
    agentResult = { reply: '', toolRuns: [], iterations: 0, trace: null };
    t = Date.now();
    toolReady = allowedToolNames.size > 0 && !(cls.missingToolArgs || []).length;
    // An Intent's Procedure is its only tool plan (the older metadata.tool_sequence is gone, m021).
    configuredToolSequence = [];
    if (toolReady
      && !injection
      && !offScope
      && pendingDecision !== 'cancel'
      && !['ask', 'confirm', 'handoff'].includes(effectiveAction)) {
      if (isTypedProcedure(procedure)) {
        // The procedure's own tool steps, in its order (§6.1).
        const run = await runProcedure({
          procedure,
          slots: mergedSlots,
          customer: snapshot || customer || {},
          confirmed: confirmationApproved,
          toolSpec: (name) => (allowedToolNames.has(name) ? getTool(name) : null),
          callTool: (name, args) => callRead(name, args, () => runTool(name, { args, session, sessionId: session.id, text: userText }, { session, contactNumber: session.contact_number })),
        });
        agentResult = {
          reply: '',
          toolRuns: run.toolRuns.filter((r) => r.error !== 'confirmation_required'),
          iterations: run.toolRuns.length,
          trace: {
            model: 'procedure',
            tool_calls: run.toolRuns.map((r) => ({ tool: r.tool, ok: r.ok, step: r.step })),
            iterations: run.toolRuns.length,
            procedure: { id: procedure.id, path: run.walk.path, stop: run.walk.stop, notes: run.walk.notes },
          },
        };
        trace.stages.procedure.run = agentResult.trace.procedure;
      }

      // A confirmed pending action is a decision already made: run exactly the tool and
      // arguments the customer said yes to, never ask the LLM tool loop to decide again
      // (with a quote tool also bound it would often just re-describe the order).
      const confirmedPendingCall = confirmationApproved
        && cls.toolName
        && allowedToolNames.has(cls.toolName);
      const directCall = !overrides.force_agent
        && cls.toolName
        && (confirmedPendingCall || (cls.toolName === getIntentPrimaryToolName(resolvedIntentRow)
        // Free mode adds the learn.* drafting tools; they must not stop the intent's
        // own tool from running directly (it would fall to the LLM tool loop instead).
        && [...allowedToolNames].filter((name) => !LEARNING_TOOLS.includes(name)).length === 1));
      if (isTypedProcedure(procedure)) {
        // Handled above.
      } else if (directCall) {
        const toolStarted = Date.now();
        const result = await callRead(cls.toolName, cls.toolArgs, () => runTool(cls.toolName, {
          args: cls.toolArgs,
          session,
          sessionId: session.id,
          text: userText,
        }, { session, contactNumber: session.contact_number }));
        agentResult = {
          reply: '',
          toolRuns: [{
            tool: cls.toolName,
            call: { name: cls.toolName, args: cls.toolArgs },
            ok: result?.ok !== false,
            result,
            data: result?.data || null,
            error: result?.ok === false ? result?.message || 'tool_failed' : null,
            depth: 1,
            ms: Date.now() - toolStarted,
            write: Boolean(getTool(cls.toolName)?.write),
          }],
          iterations: 1,
          trace: {
            model: 'direct_tool_call',
            tool_calls: [{ tool: cls.toolName, ok: result?.ok !== false }],
            iterations: 1,
          },
        };
      } else {
        agentResult = await runAgentTurn({
          session, userText,
          // The intent's active procedure rides on the intent: the agent's system message shows its steps.
          intent: procedure ? { ...resolvedIntentRow, procedure } : resolvedIntentRow,
          customerSnapshot: snapshot,
          // Facts only: phrasings are what customers say, not knowledge.
          ragHints: (ragResult.knowledge || []).slice(0, 8),
          contextSections: composerContextSections(turnCtx),
          allowedToolNames,
          initialToolCall: cls.toolName ? { name: cls.toolName, args: cls.toolArgs } : null,
          model: loopModel?.model_name || loopModel?.name || settings.composeModel,
          temperature: overrides.temperature ?? loopModel?.temperature
            ?? loopModel?.metadata?.default_params?.temperature ?? settings.temperature,
          maxIterations: Number(overrides.max_iterations || 5),
          // Defense in depth: the gate above only lets writes through once confirmed.
          writesApproved: confirmationApproved || !needsConfirmation,
          returnTrace,
          modelRow: loopModel,
        });
      }
    } else if (effectiveAction === 'confirm' && !injection && !offScope) {
      // Before asking "shall I place it?", show what the POS would charge: run the write
      // tool's read-only preview (e.g. water.order.quote) so the question carries real totals.
      const previewName = getTool(cls.toolName || getIntentPrimaryToolName(resolvedIntentRow))?.preview;
      if (previewName && getTool(previewName) && !getTool(previewName).write) {
        const previewStarted = Date.now();
        const result = await callRead(previewName, cls.toolArgs, () => runTool(previewName, {
          args: cls.toolArgs,
          session,
          sessionId: session.id,
          text: userText,
        }, { session, contactNumber: session.contact_number }));
        // The customer says yes to what was quoted: pin the product the preview resolved,
        // so the write places that exact product and not whatever "oo, tuloy po" matches.
        if (result?.ok !== false && result?.data?.product_id && !cls.toolArgs?.product_id) {
          cls.toolArgs = { ...(cls.toolArgs || {}), product_id: result.data.product_id };
        }
        agentResult = {
          reply: '',
          toolRuns: [{
            tool: previewName,
            call: { name: previewName, args: cls.toolArgs },
            ok: result?.ok !== false,
            result,
            data: result?.data || null,
            error: result?.ok === false ? result?.message || 'tool_failed' : null,
            depth: 1,
            preview: true,
            ms: Date.now() - previewStarted,
          }],
          iterations: 1,
          trace: { model: 'confirmation_preview', tool_calls: [{ tool: previewName, ok: result?.ok !== false }], iterations: 1 },
        };
        // Nothing to confirm (no cancellable order, product sold out…): say why instead of
        // asking a yes/no the write would refuse anyway.
        if (result?.ok === false) {
          effectiveAction = 'respond';
          trace.stages.tools.action = 'respond';
          trace.stages.confirmation.awaiting = false;
          trace.stages.confirmation.preview_refused = result?.message || true;
        }
      }
    }
    timings.agent = Date.now() - t;
    // Every result is kept in the ledger with its age; the outputs a tool declares become slots.
    for (const run of agentResult.toolRuns || []) {
      if (!run?.tool || run.error === 'confirmation_required' || run.result?.cached) continue;
      const saved = ledgerOf(state).applyToolResult({
        tool: run.tool, args: run.call?.args || {}, result: run.result || { ok: run.ok, data: run.data }, saves: getTool(run.tool)?.saves || null,
      });
      if (saved.length) run.slot_updates = Object.fromEntries(saved.map((k) => [k, ledgerOf(state).get(k)]));
    }
    mergedSlots = ledgerOf(state).view();
    session.slots = mergedSlots;

    trace.stages.agent = {
      latency_ms: timings.agent,
      iterations: agentResult.iterations,
      model: agentResult.trace?.model || loopModel?.model_name || loopModel?.name || null,
      tool_calls: agentResult.trace?.tool_calls || [],
      tool_runs: agentResult.toolRuns || [],
    };
  } finally {
    Object.assign(state, { sessionId, contactNumber, userText, overrides, returnTrace, timings, trace, session, snapshot, customer, cls, resolvedIntentRow, mergedSlots, turnCtx, settings, t, resolved, injection, offScope, composeModel, ragResult, pendingDecision, confirmationApproved, needsConfirmation, effectiveAction, allowedToolNames, procedure, agentResult, toolReady, configuredToolSequence, toolRuns });
  }
}
