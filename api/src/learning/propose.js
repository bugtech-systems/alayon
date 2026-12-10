// Training Mode proposals (Studio v2 §5). When a Training turn cannot place a message, the
// turn records a proposal (proposals.js) and, after the reply is sent, this drafts it into an
// IntentProposal: the intent form, a typed procedure (§6.1), the answer template and the
// evidence it came from. When the catalog already has a close intent, the proposal is an
// improvement to that intent (new phrasings, slots, steps) instead of a new one.
// Nothing here changes the live agent: a person reviews, customizes and approves.
import { q, one, nowMs } from '../db.js';
import { log } from '../logger.js';
import { Procedure } from '../memory/schemas.js';
import { draftIntentFromProposal } from '../intents/draft.js';
import { draftModel } from './draftModel.js';

/** Scores this close to an existing intent make the proposal an improvement to it. */
export const CLOSE_INTENT_SCORE = 0.2;

const firstSentence = (s, max = 500) => {
  const t = String(s || '').trim();
  const m = /^(.{10,}?[.!?])(\s|$)/.exec(t);
  return (m ? m[1] : t).slice(0, max);
};

const guessLanguage = (text) => {
  const s = String(text || '').toLowerCase();
  const tl = /\b(po|ba|ang|ng|mga|kayo|ako|pa|naman|yung|sa|na)\b/.test(s);
  const en = /\b(the|is|are|can|you|i|my|please|how|what)\b/.test(s);
  return tl && en ? 'taglish' : tl ? 'tagalog' : en ? 'english' : 'taglish';
};

/**
 * A typed procedure from an intent draft: ask each required slot, confirm before a write,
 * call the tools, then respond. Returns the procedure record, or null when it does not check.
 * @param {object} draft  checked intent draft (intents/draft.js)
 * @param {Map<string, {mutating?: boolean}>} tools
 */
export function procedureFromDraft(draft, tools = new Map()) {
  if (!draft?.name) return null;
  const steps = [];
  for (const s of draft.slot_schema || []) {
    if (!s.required) continue;
    steps.push({ action: 'ask', slot: s.name, instruction: s.prompt || `Ask for the ${s.label || s.name.replace(/_/g, ' ')}` });
  }
  let confirmed = false;
  const argsFor = (tool) => (tool === draft.tool_name
    ? Object.fromEntries(Object.entries(draft.tool_payload_map || {}).map(([arg, slot]) => [arg, `{{slots.${slot}}}`]))
    : {});
  const addTool = (tool, instruction) => {
    if (tools.get(tool)?.mutating && !confirmed) {
      steps.push({ action: 'confirm', instruction: draft.confirmation_template || 'Confirm the details with the customer before going ahead' });
      confirmed = true;
    }
    steps.push({ action: 'tool', tool, args_map: argsFor(tool), instruction });
  };
  let usedMainTool = false;
  for (const s of draft.procedure_steps || []) {
    if (s.tool && tools.has(s.tool)) {
      addTool(s.tool, s.instruction);
      if (s.tool === draft.tool_name) usedMainTool = true;
    } else {
      steps.push({ action: 'respond', instruction: s.instruction });
    }
  }
  if (draft.tool_name && !usedMainTool && tools.has(draft.tool_name)) addTool(draft.tool_name, `Call ${draft.tool_name}`);
  steps.push({ action: 'respond', instruction: draft.response_template ? 'Reply with the answer template: what was done and what was found' : 'Tell the customer what was done and what was found' });
  const parsed = Procedure.safeParse({
    intent: draft.name,
    goal: firstSentence(draft.description) || `${draft.title || draft.name} is done`,
    preconditions: [],
    steps: steps.slice(0, 30),
  });
  return parsed.success ? parsed.data : null;
}

/** The store intent the turn came closest to, when close enough to improve instead of add. */
export function closeIntent(candidates = [], intents = []) {
  const names = new Set(intents.map((i) => i.name));
  const best = (candidates || [])
    .map((c) => ({ name: c?.intent || c?.name, score: Number(c?.score) }))
    .filter((c) => c.name && names.has(c.name) && !['fallback', 'help_menu'].includes(c.name) && Number.isFinite(c.score))
    .sort((a, b) => b.score - a.score)[0];
  return best && best.score >= CLOSE_INTENT_SCORE ? best : null;
}

/** What an improvement adds to an existing intent: phrasings, slots and steps it lacks. */
export function improvementFor(target, draft, utterances = []) {
  const known = new Set((target?.examples || []).map((e) => String(e).trim().toLowerCase()));
  const phrasings = [...new Set([...utterances, ...(draft?.examples || [])].map((e) => String(e).trim()).filter(Boolean))]
    .filter((e) => !known.has(e.toLowerCase())).slice(0, 8);
  const slotNames = new Set((Array.isArray(target?.slot_schema) ? target.slot_schema : []).map((s) => (typeof s === 'string' ? s : s?.name)));
  const slots = (draft?.slot_schema || []).filter((s) => !slotNames.has(s.name));
  return { add_phrasings: phrasings, add_slots: slots };
}

/**
 * Draft a recorded proposal into an IntentProposal and keep it on the proposal row
 * (suggested.intent_draft, suggested.proposal). Safe to run after the reply: errors are logged.
 */
export async function draftTrainingProposal(proposalId, { by = 'training' } = {}) {
  const p = await one(`SELECT * FROM ai_intent_proposals WHERE id = $1`, [proposalId]);
  if (!p || p.suggested?.proposal) return null;
  const { intentTools } = await import('../routes/intentStudio.js');
  const tools = intentTools();
  const intents = await q(`SELECT name, scope, description, examples, slot_schema FROM ai_intents WHERE deleted_at IS NULL AND is_active ORDER BY name`);
  const utterances = [String(p.utterance || '').trim()].filter(Boolean);
  const close = closeIntent(p.top_candidates, intents);
  const out = await draftIntentFromProposal({
    utterances, suggestedName: close?.name || p.suggested_name, tools, intents, llm: draftModel,
  });
  const d = out.draft;
  const target = close ? intents.find((i) => i.name === close.name) : null;
  const procedure = d ? procedureFromDraft(close ? { ...d, name: close.name } : d, tools) : null;
  const proposal = d ? {
    kind: close ? 'improvement' : 'new_intent',
    target_intent: close?.name || null,
    name: close?.name || d.name,
    description: d.description,
    goal: procedure?.goal || firstSentence(d.description),
    slots: d.slot_schema,
    procedure,
    tools: d.tool_name ? [{ name: d.tool_name, args_from: d.tool_payload_map }] : [],
    flow: { next: d.next_intents, complete_into: null, fallback: d.fallback_message, terminal: d.is_terminal },
    examples: d.examples.map((text) => ({ text, language: guessLanguage(text) })),
    response_template: d.response_template,
    evidence: { session_id: p.session_id, message_ids: [p.message_id].filter(Boolean) },
    confidence: p.confidence == null ? null : Number(p.confidence),
    change: close ? { ...improvementFor(target, d, utterances), score: close.score } : null,
    status: 'proposed',
  } : null;
  const saved = {
    intent_draft: { draft: d, checks: out.checks, model: out.model, drafted_by: out.drafted_by, by, at: nowMs() },
    proposal,
  };
  await q(`UPDATE ai_intent_proposals SET suggested = COALESCE(suggested, '{}'::jsonb) || $2::jsonb, updated_at = $3 WHERE id = $1`,
    [p.id, JSON.stringify(saved), nowMs()]);
  return saved;
}

/** Fire-and-forget wrapper for the pipeline: drafting never delays or fails a turn. */
export function draftInBackground(proposalId) {
  return draftTrainingProposal(proposalId).catch((e) => {
    log.warn?.('[learning] training proposal draft failed', e?.message);
    return null;
  });
}
