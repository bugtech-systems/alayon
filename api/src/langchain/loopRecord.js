// src/langchain/loopRecord.js
// A compact, queryable record of one agent turn, stored on the outbound message as
// meta.loop. The full trace (prompts, raw model output, RAG hits) is returned to the
// studio when asked for but is too large to keep per turn; this record keeps what the
// agent-loop reports need: per-stage latency, the routing decision and where it came
// from, retrieval, tools and their outcome, confirmation state, every guard that changed
// the reply, and the language of the turn.
'use strict';

import { getTool } from '../tools/index.js';

export const LOOP_RECORD_VERSION = 1;

const TL_WORDS = new Set(('po ko mo na ng mga ba sa ang si ni nang pa lang naman kayo kami namin ninyo '
  + 'ito iyan yan yung yun ano saan kailan bakit paano magkano ilan meron mayroon wala opo oo hindi '
  + 'salamat pakisabi paki galon bukas buwas ngayon kahapon gusto pwede puwede order na-cancel '
  + 'naipasok itutuloy tuloy sige ho kasi pero tapos din rin dito doon akin amin atin inyo sila siya '
  + 'nyo niyo ka ikaw ako tayo natin lahat isang dalawa tatlo apat lima ulit muna').split(/\s+/));
const EN_WORDS = new Set(('the a an is are was were i you we they it this that your my our please '
  + 'thank thanks order orders delivery deliver tomorrow today when what how much many have has '
  + 'can could would will do does did not no yes for to of and or with at on in be been placed '
  + 'cancel cancelled confirm balance container containers price total gallon gallons').split(/\s+/));

/** 'tl' | 'en' | 'taglish' | 'unknown' from a rough word count. */
/**
 * The one label for how a Turn ran: Strict Answer mode wins, else the Learning mode
 * (off → open, guided → guided, free → training). Context and the loop record both use it.
 */
export function turnModeLabel(overrides = {}) {
  if (overrides.strict_grounding === true) return 'strict';
  return { guided: 'guided', free: 'training' }[overrides.train_mode] || 'open';
}

export function detectLanguage(text) {
  const words = String(text || '').toLowerCase().match(/[a-zñ'-]+/g) || [];
  if (!words.length) return 'unknown';
  let tl = 0, en = 0;
  for (const w of words) { if (TL_WORDS.has(w)) tl += 1; else if (EN_WORDS.has(w)) en += 1; }
  if (tl + en === 0) return 'unknown';
  const share = tl / (tl + en);
  if (share >= 0.7) return 'tl';
  if (share <= 0.2) return 'en';
  return 'taglish';
}

const SESSION_DIALECT = { tl: 'tagalog', en: 'english', taglish: 'taglish' };

/**
 * The session's dialect after a customer message: 'tagalog' | 'english' | 'taglish'.
 * A message with no telling words ("09171234567", "2") keeps the previous dialect.
 */
export function sessionDialect(text, previous = null) {
  return SESSION_DIALECT[detectLanguage(text)] || previous || 'english';
}

/** True when a reply's language fits the customer's: Filipino in → not English-only out. */
export function languageMatches(inLang, outLang) {
  if (inLang === 'unknown' || outLang === 'unknown') return null;
  if (inLang === 'en') return true; // English customers may get Taglish politeness ("po").
  return outLang !== 'en';
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

/** Build meta.loop for a completed turn. Every input is optional. */
export function buildLoopRecord({
  trace = {}, timings = {}, toolRuns = [], userText = '', reply = '',
  stage = null, awaiting = null, intent = null, confidence = null, channel = null,
} = {}) {
  const st = trace.stages || {};
  const cls = st.classification || {};
  const parsed = cls.parsed || {};
  const compose = st.compose || {};
  const grounding = compose.grounding || {};
  const conf = st.confirmation || {};
  const notes = String(parsed.notes || '');
  const inLang = detectLanguage(userText);
  const outLang = detectLanguage(reply);

  const guards = [];
  if (grounding.checked && grounding.ok === false) guards.push('grounding_blocked');
  if (grounding.unbacked_write_claim) guards.push('unbacked_write_claim');
  if (grounding.confirm_step_done_claim) guards.push('confirm_step_claim');
  if (grounding.staff_only_offer) guards.push('staff_only_offer');
  if (grounding.confirm_from_preview) guards.push('confirm_from_preview');
  if (grounding.reference_added) guards.push('reference_added');
  if (grounding.failed_write) guards.push('failed_write');
  if (compose.used_fallback_model) guards.push('fallback_model');
  if (compose.error) guards.push('compose_error');
  if (trace.recovery?.kind) guards.push(`recovery_${trace.recovery.kind}`);
  if (trace.duplicate_detected) guards.push('duplicate_reply');

  let routedBy = 'classifier';
  if (st.pending?.action) routedBy = 'pending_decision';
  else if (notes.includes('promoted_override')) routedBy = 'promoted_override';
  else if (notes.includes('downgraded')) routedBy = 'low_confidence_downgrade';
  else if (notes.includes('intent_not_allowed')) routedBy = 'flow_restricted';

  return {
    v: LOOP_RECORD_VERSION,
    channel: channel || null,
    mode: trace.policy?.label ?? (trace.overrides ? turnModeLabel(trace.overrides) : null),
    timings: {
      total: num(timings.total),
      customer: num(timings.customer),
      retrieve: num(timings.retrieve),
      classify: num(timings.classify),
      extract: num(timings.extract),
      agent: num(timings.agent),
      compose: num(timings.compose),
      persist: num(timings.persist),
    },
    route: {
      intent: intent || parsed.intent || null,
      classifier_intent: parsed.intent || null,
      action: parsed.final_action || parsed.action || null,
      confidence: num(confidence ?? parsed.confidence),
      routed_by: routedBy,
      notes: notes || null,
      flow_mode: st.flow?.mode || null,
      allowed_intents: Array.isArray(st.flow?.allowed) ? st.flow.allowed.length : null,
      scope: st.scope?.resolved || st.scope?.scope || null,
      explicit_slots: st.explicit_slots || null,
      missing_slots: Array.isArray(parsed.missing_slots) ? parsed.missing_slots : (parsed.missingSlots || null),
      forced: parsed.forced || false,
      ambiguous: parsed.ambiguous ?? null,
      candidates: Array.isArray(st.classification?.candidates) ? st.classification.candidates : null,
    },
    retrieval: {
      promoted: num(st.retrieval?.promoted_count) ?? 0,
      knowledge: num(st.retrieval?.knowledge_count) ?? 0,
      examples: num(st.retrieval?.example_count) ?? 0,
      top_promoted_score: num(st.retrieval?.results?.promoted?.[0]?.score ?? st.retrieval?.results?.promoted?.[0]?.similarity),
      top_hint: (typeof st.flow?.rag_intent_hints?.[0] === 'string' ? st.flow.rag_intent_hints[0] : st.flow?.rag_intent_hints?.[0]?.name) || null,
    },
    // Which memory shaped the reply: procedure, fact, example and phrasing ids.
    memory: compose.memory_used || null,
    price_check: compose.grounding?.prices
      ? { ok: compose.grounding.prices.ok, wrong: (compose.grounding.prices.wrong || []).length, replaced: compose.grounding.price_fallback === true }
      : null,
    models: {
      classify: cls.model || null,
      extract: st.extraction?.model || null,
      agent: st.models?.agent || null,
      compose: compose.model || null,
      compose_primary: compose.primary_model || null,
    },
    tools: (toolRuns || []).map((r) => ({
      tool: r.tool || r.call?.name || null,
      ok: r.ok !== false,
      write: Boolean(r.write ?? getTool(r.tool || r.call?.name)?.write),
      error: r.ok === false ? toolErrorText(r.error || r.result?.error || r.result?.message).slice(0, 160) : null,
      code: r.result?.code || r.result?.error_code || null,
      depth: num(r.depth),
      ms: num(r.ms),
    })),
    agent_iterations: num(st.agent?.iterations),
    confirmation: {
      required: Boolean(conf.required),
      awaiting: Boolean(conf.awaiting),
      approved: Boolean(conf.approved),
      decision: st.pending?.action || null,
      tool: conf.tool || null,
      preview_refused: conf.preview_refused ? true : false,
    },
    guards,
    grounding_unverified: Array.isArray(grounding.unverified) ? grounding.unverified.slice(0, 8) : [],
    outcome: {
      stage, awaiting: awaiting || null, reply_length: String(reply || '').length,
      requested_slots: awaiting === 'slot' ? (compose.awaiting_detail?.slots || []) : [],
    },
    language: { in: inLang, out: outLang, match: languageMatches(inLang, outLang) },
    // The pipeline stages that ran (Studio v2 §3): time and a short outcome each.
    pipeline: Array.isArray(trace.pipeline)
      ? trace.pipeline.map((p) => ({ stage: p.stage, ms: num(p.ms), outcome: p.outcome || null }))
      : null,
    // The response contract (§10): what the turn did and found, after the guard's check.
    plan: st.response_plan ? {
      did: (st.response_plan.did || []).slice(0, 8),
      found: (st.response_plan.found || []).slice(0, 12),
      needs: st.response_plan.needs || null,
      confirm: st.response_plan.confirm || null,
      next: st.response_plan.next || null,
      dropped: (st.guard?.dropped || []).map((d) => ({ label: d.label, value: d.value, reason: d.reason })).slice(0, 8),
      templated: Boolean(st.guard?.rendered),
    } : null,
  };
}

/** A tool error as readable text: a string, an { code, message } object, or 'failed'. */
export function toolErrorText(e) {
  if (!e) return 'failed';
  if (typeof e === 'string') return e;
  return String(e.message || e.error?.message || e.error || e.code || JSON.stringify(e));
}
