// src/workflow/classify.js
'use strict';

import { q } from '../db.js';
import { log } from '../logger.js';
import { truncateTracePayload } from '../utils/traceUtils.js';
import { buildChat } from '../ai/llm.js';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { resolveModels } from '../langchain/models.js';
import { approxTokens } from '../utils/tokens.js';

/* ────────────────────────────────────────────────────────── */
/*  Intent loading / allow-list                               */
/* ────────────────────────────────────────────────────────── */

export async function loadIntents() {
  console.log('[classify][loadIntents] loading active intents from DB');
  const rows = await q(
    `SELECT * FROM ai_intents
      WHERE is_active = TRUE AND deleted_at IS NULL
      ORDER BY priority DESC, name ASC`,
  );

  console.log(rows, 'ROOOWS INTENT')
  console.log('[classify][loadIntents] loaded', rows?.length ?? 0, 'intents:',
    (rows || []).map((i) => i.name));
  return rows;
}

export async function getAllowedIntents({
  flowMode, currentIntent, ragIntents = [], allIntents,
}) {
  console.log('[classify][getAllowedIntents] input:', {
    flowMode,
    currentIntent,
    ragIntents: ragIntents.map((r) => r.intent),
    allIntentCount: allIntents?.length ?? 0,
  });

  const cur = currentIntent ? allIntents.find((i) => i.name === currentIntent) : null;
  const nextSet = new Set(cur?.next_intents || []);
  console.log('[classify][getAllowedIntents] current intent resolved:', cur?.name || null,
    'next_intents:', Array.from(nextSet), 'scope:', cur?.scope || null);

  if (flowMode === 'strict') {
    const filtered = allIntents.filter((i) => nextSet.has(i.name));
    const result = filtered.length ? filtered : [cur || allIntents[0]].filter(Boolean);
    console.log('[classify][getAllowedIntents] strict mode -> allowed:', result.map((i) => i.name));
    return result;
  }
  if (flowMode === 'guided') {
    const scope = cur?.scope || 'general';
    const filtered = allIntents.filter((i) => i.scope === scope || nextSet.has(i.name));
    const result = filtered.length ? filtered : [cur || allIntents[0]].filter(Boolean);
    console.log('[classify][getAllowedIntents] guided mode scope=', scope,
      '-> allowed:', result.map((i) => i.name));
    return result;
  }
  // open
  const names = new Set(nextSet);
  for (const r of ragIntents) if (r.intent) names.add(r.intent);
  const pool = allIntents.filter((i) => names.has(i.name));
  const result = pool.length ? pool : allIntents.slice(0, 12);
  console.log('[classify][getAllowedIntents] open mode candidate names:', Array.from(names),
    '-> allowed:', result.map((i) => i.name));
  return result;
}

/* ────────────────────────────────────────────────────────── */
/*  Classifier — JSON prompting, no tool-calls                */
/* ────────────────────────────────────────────────────────── */

const MAX_ATTEMPTS = 2;

export async function classifyIntent({
  userText,
  session,
  allowedIntents,
  ragContextText,
  tools = [],
  customerSnapshot = null,
  promoted = [],
  knowledge = [],
  examples = [],
  settings,
  intent
}) {
  const startedAt = Date.now();
  console.log('[classify] === classifyIntent start ===');
  console.log('[classify] userText:', userText);
  console.log('[classify] session:', safeStringify(session));
  console.log('[classify] allowedIntents:', allowedIntents.map((i) => i.name));
  console.log('[classify] ragContextText length:', (ragContextText || '').length);
  console.log('[classify] tools:', tools.map((t) => t.name));
  console.log('[classify] customerSnapshot:', safeStringify(customerSnapshot));
  console.log('[classify] promoted count:', promoted.length,
    'knowledge count:', knowledge.length, 'examples count:', examples.length);
  



  if (!allowedIntents.length) {
    console.log('[classify] no allowed intents -> returning fallback');
    return fallbackResult(
      { intent: null, confidence: 0, slots: {}, reason: 'no_allowed_intents' },
      { userText, model: null, allowedIntents, tools, promoted, knowledge, examples, startedAt },
    );
  }

  let models = await resolveModels({intent, settings});

  let model = models?.classify;
  let maxTokens = settings?.max_response_length || 400;
  let temperature = model?.temperature || 0.15


  const system = buildClassifierSystem();
  const baseUser = buildClassifierUser({
    userText, session, allowedIntents, ragContextText,
    tools, customerSnapshot, promoted, knowledge, examples, intent
  });

  const tryModel = async (m, userPayload = baseUser) => {
    const llm = buildChat({ model: m, temperature, maxTokens });
    const res = await llm.invoke([new SystemMessage(system), new HumanMessage(userPayload)]);
    const text = String(res.content ?? '').trim();
    return text || null;
  };

  console.log('[classify] === SYSTEM PROMPT ===\n' + system);
  console.log('[classify] === USER PROMPT (base) ===\n' + baseUser);

  let lastRaw = '';
  let lastError = '';
  let completionTokenCount = 0;
  const attemptHistory = [];

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    // console.log('[classify] attempt', attempt + 1, 'of', MAX_ATTEMPTS);

    const user =
      attempt === 0
        ? baseUser
        : `${baseUser}\n\nREPAIR: Your previous reply was not valid JSON. ` +
          `Reply with ONLY a single JSON object and nothing else. No prose, no code fences.`;

    if (attempt > 0) {
      console.log('[classify] === USER PROMPT (repair attempt', attempt + 1, ') ===\n' + user);
    }

    const attemptStartedAt = Date.now();
    const attemptInput = approxTokens(`${system}\n${user}`);
    try {
      const res = await tryModel(model?.name, user);
      const raw = extractText(res);
      lastRaw = raw;
      completionTokenCount += approxTokens(raw);
      const attemptRecord = {
        attempt: attempt + 1, model: model?.model_name || model?.name || null,
        latency_ms: Date.now() - attemptStartedAt,
        system_tokens: approxTokens(system), user_tokens: approxTokens(user),
        prompt_tokens: attemptInput, completion_tokens: approxTokens(raw),
      };
      // console.log(res, system, user, 'CLASSIFYING')
      console.log('[classify] raw model output:\n' + raw);

      const parsed = tryParseJson(raw);
      attemptRecord.parsed = !!parsed;
      attemptHistory.push(attemptRecord);
      console.log('[classify] parsed JSON:', safeStringify(parsed));

      if (parsed) {
        const normalized = normalizeClassification(parsed, promoted);
        console.log('[classify] normalized classification:', safeStringify(normalized));
        if (normalized) {
          console.log('[classify] returning intent:', normalized.intent?.name,
            'confidence:', normalized.confidence,
            'slots:', safeStringify(normalized.slots),
            'reason:', normalized.reason);
          return {
            ...normalized,
            trace: traceBase({
              userText, model, allowedIntents, tools,
              promoted, knowledge, examples,
              userPayload: user, rawOutput: raw,
              systemPrompt: system, temperature, maxTokens, attempt: attempt + 1, startedAt, completionTokenCount, attemptHistory,
            }),
          };
        }
        lastError = 'schema_mismatch';
        console.warn('[classify] schema mismatch: intent not in allowed list. parsed.intent =',
          parsed?.intent ?? parsed?.intent_name ?? parsed?.name ?? parsed?.label);
      } else {
        lastError = 'json_parse_failed';
        console.warn('[classify] JSON parse failed for raw output');
      }
    } catch (e) {
      lastError = String(e?.message || e);
      attemptHistory.push({
        attempt: attempt + 1, model: model?.model_name || model?.name || null,
        latency_ms: Date.now() - attemptStartedAt,
        system_tokens: approxTokens(system), user_tokens: approxTokens(user),
        prompt_tokens: attemptInput, completion_tokens: 0,
        parsed: false, error: lastError,
      });
      log.warn('[classify] invoke failed', lastError);
      console.error('[classify] invoke threw:', e);
    }
  }

  /* Deterministic fallback — never repeats a canned reply,
     falls through to whatever is the top-scoring allowed intent. */
  log.warn('[classify] falling back after', MAX_ATTEMPTS, 'attempts:', lastError);
  console.warn('[classify] FALLBACK. lastError =', lastError,
    'lastRaw =', lastRaw,
    '-> intent =', allowedIntents[0]?.name);
  const fallback = {
    intent: allowedIntents[0] || null,
    confidence: 0.1,
    slots: {},
    reason: `fallback:${lastError || 'unknown'}`,
  };
  return fallbackResult(fallback, {
    userText, model, allowedIntents, tools, promoted, knowledge, examples,
    userPayload: baseUser, rawOutput: lastRaw,
    systemPrompt: system, temperature, maxTokens, attempt: attemptHistory.length, startedAt, completionTokenCount, attemptHistory,
  });
}

/* ────────────────────────────────────────────────────────── */
/*  Prompt builders                                           */
/* ────────────────────────────────────────────────────────── */

function buildClassifierSystem() {
  const system = [
    'You are the Alayon intent classifier.',
    'You output ONLY a single JSON object — no prose, no markdown, no code fences.',
    'The JSON object MUST match this exact shape:',
    '{"intent":"<one_of_allowed>","confidence":<0..1>,"slots":{...},"reason":"<short>"}',
    '',
    'RULES:',
    '1. "intent" MUST be exactly one of the names in ALLOWED INTENTS. Never invent names.',
    '2. "confidence" is a float between 0 and 1.',
    '3. "slots" is an object with any slot values you can extract from the user message.',
    '   Use snake_case keys. Omit slots you cannot extract. Example: {"quantity":3,"address":"Makati"}.',
    '4. "reason" is a short one-sentence justification (<=120 chars).',
    '5. If the user message is ambiguous, pick the closest allowed intent and set a low confidence.',
    '6. NEVER respond with prose, questions, or tool calls. Only the JSON object.',
    '',
    'VALID EXAMPLE:',
    '{"intent":"alayon_help","confidence":0.82,"slots":{},"reason":"Customer wants list of serviecs."}',
  ].join('\n');
  console.log('[classify][buildClassifierSystem] system prompt length:', system.length);
  return system;
}

function buildClassifierUser({
  userText, session, allowedIntents, ragContextText,
  tools, customerSnapshot, promoted, knowledge, examples, intent
}) {
  console.log('[classify][buildClassifierUser] building prompt with:',
    'allowedIntents:', allowedIntents.length,
    'tools:', tools.length,
    'ragContextText len:', (ragContextText || '').length,
    'promoted:', promoted.length,
    'knowledge:', knowledge.length,
    'examples:', examples.length);


    let classifyPrompt = intent?.metadata?.classify_prompt ?? ''
  const intentList = allowedIntents
    .map((i) => {
      const tags = [];
      if (i.confirmation_required) tags.push('needs-confirmation');
      if (i.requires_tool) tags.push('needs-tool');
      if (i.metadata?.requires_subscription) tags.push('needs-subscription');
      const slots = Array.isArray(i.slot_schema)
        ? i.slot_schema.map((s) => s.name).filter(Boolean)
        : [];
      const slotHint = slots.length ? ` slots=[${slots.join(',')}]` : '';
      return `- ${i.name}: ${i.description || ''}${tags.length ? ' [' + tags.join(',') + ']' : ''}${slotHint}`;
    })
    .join('\n');

  const toolsList = tools.length
    ? tools.map((t) => `- ${t.name}: ${t.description || ''}${t.write ? ' [write]' : ''}`).join('\n')
    : '(none)';


  const user = [
    `SESSION: scope=${session.current_scope || '-'} intent=${session.current_intent || '-'} awaiting=${session.awaiting || '-'}`,
    `SLOTS: ${safeStringify(session.slots || {})}`,
    customerSnapshot ? `CUSTOMER: ${safeStringify(customerSnapshot)}` : null,
    '',
    'ALLOWED INTENTS:',
    intentList || '- (none)',
    '',
    'AVAILABLE TOOLS:',
    toolsList,
    '',
    'RAG CONTEXT:',
    ragContextText || '(none)',
    '',
    `USER: ${userText}`,
    '',
    'Respond with ONLY the JSON object.',
    classifyPrompt
  ].filter(Boolean).join('\n');

  console.log('[classify][buildClassifierUser] intentList block:\n' + intentList);
  console.log('[classify][buildClassifierUser] toolsList block:\n' + toolsList);
  console.log('[classify][buildClassifierUser] rag context snippet:',
    (ragContextText || '').slice(0, 300));
  console.log('[classify][buildClassifierUser] final user prompt length:', user.length);

  return user;
}

/* ────────────────────────────────────────────────────────── */
/*  Response parsing                                          */
/* ────────────────────────────────────────────────────────── */

function extractText(res) {
  if (!res) return '';
  if (typeof res === 'string') return res;
  if (typeof res.content === 'string') return res.content;
  if (Array.isArray(res.content)) {
    return res.content
      .map((p) => (typeof p === 'string' ? p : p?.text || ''))
      .join('');
  }
  return String(res?.content ?? '');
}

function tryParseJson(raw) {
  if (!raw) return null;

  // 1. Direct parse
  const direct = safeJSON(raw);
  if (direct) {
    console.log('[classify][tryParseJson] direct parse succeeded');
    return direct;
  }

  // 2. Strip code fences ```json ... ```
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    const j = safeJSON(fenced[1]);
    if (j) {
      console.log('[classify][tryParseJson] fenced parse succeeded');
      return j;
    }
    console.log('[classify][tryParseJson] fenced parse failed, block:',
      fenced[1].slice(0, 500));
  }

  // 3. First {...} balanced block
  const block = extractFirstJsonObject(raw);
  if (block) {
    const j = safeJSON(block);
    if (j) {
      console.log('[classify][tryParseJson] balanced-block parse succeeded');
      return j;
    }
    console.log('[classify][tryParseJson] balanced-block parse failed, block:',
      block.slice(0, 500));
  }

  // 4. Last resort — try to repair common issues (trailing commas, single quotes)
  const repaired = repairJson(raw);
  const repairedParsed = safeJSON(repaired);
  if (repairedParsed) {
    console.log('[classify][tryParseJson] repaired parse succeeded. repaired:',
      repaired.slice(0, 500));
    return repairedParsed;
  }
  console.warn('[classify][tryParseJson] all parse strategies failed. raw:',
    raw.slice(0, 1000));
  return null;
}

function extractFirstJsonObject(s) {
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

function repairJson(s) {
  if (!s) return s;
  let out = extractFirstJsonObject(s) || s;
  // Strip trailing commas before } or ]
  out = out.replace(/,\s*([}\]])/g, '$1');
  // Convert single quotes around keys and strings (best-effort)
  out = out.replace(/([{,]\s*)'([^']*)'(\s*:)/g, '$1"$2"$3');
  out = out.replace(/:\s*'([^']*)'/g, ': "$1"');
  return out;
}

function safeJSON(str) {
  try { return JSON.parse(str); } catch { return null; }
}

/* ────────────────────────────────────────────────────────── */
/*  Normalisation                                            */
/* ────────────────────────────────────────────────────────── */

function normalizeClassification(parsed, allowedIntents) {
  if (!parsed || typeof parsed !== 'object') {
    console.warn('[classify][normalize] parsed is not an object:', parsed);
    return null;
  }

  const intentName =
    parsed.intent || parsed.intent_name || parsed.name || parsed.label || null;
  console.log('[classify][normalize] intentName candidate:', intentName);
  const chosen = allowedIntents.find((i) => i.name === intentName);
  if (!chosen) {
    console.warn('[classify][normalize] intent not in allowed list. allowed:',
      allowedIntents.map((i) => i.name));
    return null;
  }

  const confidenceRaw = Number(parsed.confidence ?? parsed.score ?? 0);
  const confidence = Number.isFinite(confidenceRaw)
    ? Math.max(0, Math.min(1, confidenceRaw))
    : 0;

  let slots = parsed.slots || parsed.entities || parsed.args || {};
  if (Array.isArray(slots)) {
    // legacy shape: [{name, value}]
    const obj = {};
    for (const s of slots) {
      if (s?.name) obj[s.name] = s.value ?? s.value_str ?? null;
    }
    slots = obj;
  }
  if (!slots || typeof slots !== 'object' || Array.isArray(slots)) slots = {};

  console.log('[classify][normalize] final slots:', safeStringify(slots),
    'confidence:', confidence,
    'reason raw:', parsed.reason || parsed.why || '');

  return {
    intent: chosen || allowedIntents[0],
    confidence,
    slots,
    reason: String(parsed.reason || parsed.why || '').slice(0, 240),
  };
}

/* ────────────────────────────────────────────────────────── */
/*  Trace helpers                                             */
/* ────────────────────────────────────────────────────────── */

function traceBase({
  userText, model, allowedIntents, tools, promoted, knowledge, examples,
  userPayload, rawOutput, systemPrompt, temperature, maxTokens, attempt, startedAt, completionTokenCount, attemptHistory = [],
}) {
  const calls = Number(attempt ?? 0);
  const perCallSystemTokens = approxTokens(systemPrompt || '');
  const perCallUserTokens = approxTokens(userPayload || '');
  const perCallPromptTokens = approxTokens(`${systemPrompt || ''}\n${userPayload || ''}`);
  const trace = {
    prompt_version: 'classify.pipeline.v1',
    model: model?.model_name || model?.model || model?.modelName || model?.name || null,
    model_alias: model?.name || null,
    temperature: Number(temperature ?? model?.temperature ?? 0.15),
    max_tokens: Number(maxTokens ?? 400),
    attempts: Number(attempt ?? 0),
    attempt_history: attemptHistory,
    latency_ms: startedAt ? Date.now() - startedAt : null,
    system: truncateTracePayload(systemPrompt || ''),
    system_prompt: truncateTracePayload(systemPrompt || ''),
    user_payload: truncateTracePayload(userPayload),
    raw_output: truncateTracePayload(rawOutput),
    system_tokens: attemptHistory.length ? attemptHistory.reduce((sum, item) => sum + Number(item.system_tokens || 0), 0) : perCallSystemTokens * calls,
    user_tokens: attemptHistory.length ? attemptHistory.reduce((sum, item) => sum + Number(item.user_tokens || 0), 0) : perCallUserTokens * calls,
    per_attempt_prompt_tokens: perCallPromptTokens,
    prompt_tokens: attemptHistory.length ? attemptHistory.reduce((sum, item) => sum + Number(item.prompt_tokens || 0), 0) : perCallPromptTokens * calls,
    completion_tokens: attemptHistory.length ? attemptHistory.reduce((sum, item) => sum + Number(item.completion_tokens || 0), 0) : completionTokenCount ?? approxTokens(rawOutput || ''),
    estimated: true,
    allowed: allowedIntents.map((i) => i.name),
    allowed_tools: tools.map((t) => t.name),
    promoted_count: promoted.length,
    knowledge_count: knowledge.length,
    example_count: examples.length,
  };
  console.log('[classify][traceBase] trace assembled:', safeStringify({
    model: trace.model,
    allowed: trace.allowed,
    allowed_tools: trace.allowed_tools,
    promoted_count: trace.promoted_count,
    knowledge_count: trace.knowledge_count,
    example_count: trace.example_count,
    user_payload_len: trace.user_payload?.length,
    raw_output_len: trace.raw_output?.length,
  }));
  return trace;
}

function fallbackResult(fallback, ctx) {
  console.log('[classify][fallbackResult] intent:',
    fallback.intent?.name ?? fallback.intent,
    'confidence:', fallback.confidence,
    'reason:', fallback.reason);
  return {
    intent: fallback.intent,
    confidence: fallback.confidence,
    slots: fallback.slots || {},
    reason: fallback.reason,
    trace: traceBase({
      userText: ctx.userText,
      model: ctx.model,
      allowedIntents: ctx.allowedIntents || [],
      tools: ctx.tools || [],
      promoted: ctx.promoted || [],
      knowledge: ctx.knowledge || [],
      examples: ctx.examples || [],
      userPayload: ctx.userPayload || '',
      rawOutput: ctx.rawOutput || '',
      systemPrompt: ctx.systemPrompt || '',
      temperature: ctx.temperature,
      maxTokens: ctx.maxTokens,
      attempt: ctx.attempt,
      startedAt: ctx.startedAt,
      completionTokenCount: ctx.completionTokenCount,
      attemptHistory: ctx.attemptHistory || [],
    }),
  };
}

function safeStringify(v) {
  try { return JSON.stringify(v); } catch { return '{}'; }
}
