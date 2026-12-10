// Pipeline stage: guard. Checks the ResponsePlan before anything is persisted (Studio v2 §10).
import { checkPlanSources, renderTemplate } from '../responsePlan.js';

/**
 * Guard: keep only found values their source holds, then, for an intent with a reply
 * template, render the reply from the checked plan. A question (a missing slot, a yes/no,
 * a handoff) keeps the composed reply: templates shape answers.
 */
export async function guard(state) {
  const { responsePlan, agentResult, ragResult, composed, trace, effectiveAction, mergedSlots, customer, replyTemplate } = state;
  if (!responsePlan) {
    trace.stages.guard = { checked: false };
    return;
  }
  const { plan, dropped } = checkPlanSources(responsePlan, {
    toolRuns: agentResult?.toolRuns || [],
    knowledge: ragResult?.knowledge || [],
  });
  state.responsePlan = plan;
  trace.stages.response_plan = plan;
  trace.stages.guard = { checked: true, kept: plan.found.length, dropped };

  if (replyTemplate && composed && !composed.awaiting && ['respond', 'proceed'].includes(effectiveAction)) {
    const rendered = renderTemplate(replyTemplate, {
      ...plan,
      slots: mergedSlots || {},
      customer: { name: customer?.first_name || customer?.name || '' },
    });
    if (rendered) {
      trace.stages.guard.rendered = true;
      if (trace.stages.compose) {
        trace.stages.compose.reply_composed = composed.reply;
        trace.stages.compose.reply = rendered;
        trace.stages.compose.template = replyTemplate;
      }
      composed.reply = rendered;
    }
  }
}
