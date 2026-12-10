// "Learned as" (Studio v2 §7.5): before a proposal is approved, the model restates what it is
// about to learn in its own words, first person, so the reviewer sees how the agent
// understood it. The reviewer can edit the text; it is kept on the procedure (learned_as).
import { draftModel } from './draftModel.js';

const SYSTEM = `You are a store's customer chat agent. A reviewer is about to teach you a new way to handle customers.
Restate what you will do, in the first person, in plain English, in 2-5 short sentences:
when it applies, what you need from the customer, which tools you call and when you ask for a yes, and how you reply.
Use only what is in the INTENT and PROCEDURE below. No prices, balances or stock numbers. Return plain text only.`;

/** A plain restatement from the form and procedure, used when the model is unavailable. Pure. */
export function describeLearned({ form = {}, procedure = null } = {}) {
  const name = form.title || form.name || procedure?.intent || 'this intent';
  const parts = [`When a customer ${form.description ? `asks about ${name.toLowerCase()} (${String(form.description).replace(/\.$/, '')})` : `asks about ${name.toLowerCase()}`}, I handle it as ${form.name || procedure?.intent || name}.`];
  const steps = procedure?.steps || [];
  const asks = steps.filter((s) => s.action === 'ask').map((s) => s.slot.replace(/_/g, ' '));
  if (asks.length) parts.push(`I ask for the ${asks.join(', then the ')}.`);
  const tools = steps.filter((s) => s.action === 'tool').map((s) => s.tool);
  const confirmAt = steps.findIndex((s) => s.action === 'confirm');
  if (tools.length) {
    parts.push(confirmAt >= 0
      ? `I ask the customer to confirm before ${tools.slice(-1)[0]}${tools.length > 1 ? `, after checking with ${tools.slice(0, -1).join(' and ')}` : ''}.`
      : `I call ${tools.join(', then ')}.`);
  }
  if (procedure?.goal) parts.push(`I am done when: ${String(procedure.goal).replace(/\.$/, '')}.`);
  if (form.response_template) parts.push('I reply with the answer template: what I did and what I found.');
  return parts.join(' ');
}

/**
 * The model's restatement, or the plain one when the model fails.
 * @returns {Promise<{ text: string, model: string|null, drafted_by: 'model'|'baseline' }>}
 */
export async function learnedAs({ form = {}, procedure = null } = {}, { llm = draftModel } = {}) {
  const fallback = describeLearned({ form, procedure });
  const prompt = [
    'INTENT:', JSON.stringify({
      name: form.name, title: form.title, description: form.description,
      slots: (form.slot_schema || []).map((s) => ({ name: s.name, required: s.required })),
      tool: form.tool_name || null, confirmation: form.confirmation_required || false,
      response_template: form.response_template || null,
    }),
    '', 'PROCEDURE:', JSON.stringify(procedure ? { goal: procedure.goal, steps: procedure.steps } : null),
  ].join('\n');
  try {
    const out = await llm({ system: SYSTEM, prompt, format: 'text' });
    let text = String(out?.text || '').trim();
    // A JSON-mode model may still wrap it: take the first string value.
    if (text.startsWith('{')) { try { text = String(Object.values(JSON.parse(text)).find((v) => typeof v === 'string') || ''); } catch { text = ''; } }
    if (text.length >= 20) return { text: text.slice(0, 1200), model: out?.model || null, drafted_by: 'model' };
  } catch { /* use the plain one */ }
  return { text: fallback, model: null, drafted_by: 'baseline' };
}
