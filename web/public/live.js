// Client for the Alayon AI API (proxied by the web server at /api), plus mappers
// that turn API rows and agent traces into the studio's shapes.

import { titleCase } from './engine/memory.js';

const KEY = 'alayon.api.session';
let session = (() => { try { return JSON.parse(localStorage.getItem(KEY)) || null; } catch { return null; } })();

const SRC = 'alayon.source';

export const live = {
  get user() { return session?.user || null; },
  get signedIn() { return !!session?.token; },
  reachable: false,
  // 'live' talks to the AI API; 'sandbox' runs the in-browser engine on a local copy.
  get source() { try { return localStorage.getItem(SRC) || 'live'; } catch { return 'live'; } },
  set source(v) { try { localStorage.setItem(SRC, v); } catch {} window.dispatchEvent(new Event('auth-changed')); },
};

/** True when views should read and write the real API. */
export const isLive = () => live.signedIn && live.source === 'live';

export async function checkApi() {
  try { live.reachable = (await (await fetch('/studio/config')).json()).apiReachable; } catch { live.reachable = false; }
  return live.reachable;
}

export async function login(username, password) {
  const res = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || !out.token) throw new Error(out.error || `Sign-in failed (${res.status})`);
  session = { token: out.token, user: out.user };
  try { localStorage.setItem(KEY, JSON.stringify(session)); } catch {}
  return out.user;
}

export function logout() {
  session = null;
  try { localStorage.removeItem(KEY); } catch {}
  window.dispatchEvent(new Event('auth-changed'));
}

export async function api(path, { method = 'GET', body, signal } = {}) {
  if (!session?.token) throw new Error('Sign in to the AI API first');
  const res = await fetch(`/api${path}`, {
    method, signal,
    headers: { authorization: `Bearer ${session.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) { logout(); throw new Error('Your API session expired. Sign in again.'); }
  const out = await res.json().catch(() => ({}));
  if (!res.ok || out.ok === false) throw new Error(out.error || out.message || `API ${method} ${path} failed (${res.status})`);
  return out;
}

// ---- Catalog mappers ---------------------------------------------------------

export function mapIntent(i) {
  return {
    id: i.id, name: i.name, scope: i.scope, description: i.description || '', threshold: Number(i.confidence_threshold) || 0.6,
    flow: i.flow_mode || 'open', tool: i.tool_name || null, confirm: !!(i.confirmation_required || i.metadata?.needs_confirmation),
    next: i.next_intents || [], active: i.is_active !== false, template: i.response_template || '', systemPrompt: i.system_prompt || '',
    slots: (i.slot_schema || []).map((s) => ({ name: s.name, type: s.type, label: s.label, prompt: s.prompt, required: !!s.required, regex: s.regex || null, options: s.options || s.enum || null, example: s.example || '' })),
    source: 'api',
  };
}

export async function loadIntents() {
  const out = await api('/intents?limit=500');
  return (out.data || out.rows || []).map(mapIntent);
}

export async function saveIntent(def, patch) {
  const body = {};
  if ('description' in patch) body.description = patch.description;
  if ('threshold' in patch) body.confidence_threshold = patch.threshold;
  if ('tool' in patch) body.tool_name = patch.tool;
  if ('confirm' in patch) body.confirmation_required = patch.confirm;
  if ('active' in patch) body.is_active = patch.active;
  if ('template' in patch) body.response_template = patch.template || null;
  if ('next' in patch) body.next_intents = patch.next;
  return api(`/intents/${encodeURIComponent(def.id)}`, { method: 'PATCH', body });
}

const num = (x, d = 1) => (x == null || x === '' ? d : Number(x));

export function mapTraining(r) {
  return {
    id: r.id, intent: r.intent, user: r.user_text, response: r.response_text || null, title: r.user_text?.slice(0, 60), text: r.context_text || r.response_text || r.user_text,
    scope: r.scope, kind: r.kind, dialect: r.dialect, prev: r.prev_intent || null, weight: num(r.quality), good: 0, bad: 0, uses: 0,
    source: r.source, active: r.is_active !== false, embedded: r.has_embedding, updatedAt: Number(r.updated_at) || 0,
  };
}

// Knowledge = rag/faq rows; examples = promoted/example/feedback rows.
export async function loadMemory() {
  const [rows, procs, props] = await Promise.all([
    api('/training?limit=1000'),
    api('/learning/procedures').catch(() => ({ rows: [] })),
    api('/learning/proposals?limit=200').catch(() => ({ rows: [] })),
  ]);
  const list = (Array.isArray(rows) ? rows : rows.rows || rows.data || []).map(mapTraining);
  return {
    knowledge: list.filter((r) => ['rag', 'faq'].includes(r.kind)).map((r) => ({ ...r, title: r.title || titleCase(r.intent) })),
    examples: list.filter((r) => !['rag', 'faq'].includes(r.kind)),
    procedures: (procs.rows || []).map((p) => ({
      id: p.id, intent: p.intent_name || p.intent || '', title: p.title || p.name || titleCase(p.intent_name || p.intent), status: p.status, version: p.version,
      steps: (p.steps || []).map((s) => ({ type: s.tool_name ? 'tool' : 'respond', tool: s.tool_name || null, text: s.instruction || s.text || s.title || '' })),
      weight: 1, good: 0, bad: 0, uses: 0, source: p.status || 'api', updatedAt: Number(p.updated_at) || 0,
    })),
    proposals: (props.rows || []).map((p) => ({
      id: p.id, kind: p.suggested_intent ? 'intent' : 'example', status: p.status, createdAt: Number(p.created_at) || Date.now(),
      reason: `${p.source || 'agent'}: confidence ${p.confidence != null ? Number(p.confidence).toFixed(2) : 'n/a'}${p.cluster_id ? `, cluster ${p.cluster_id}` : ''}`,
      draft: { name: p.suggested_intent || p.proposed_name || 'new_intent', intent: p.suggested_intent || p.nearest_intent || '', user: p.utterance, description: p.description || `Customer says something like “${p.utterance}”.` },
      examples: [p.utterance], live: true,
    })),
  };
}

export const saveTraining = (row, kind) => {
  const body = { kind, intent: row.intent || null, scope: row.scope || 'general', user_text: row.user || row.title || row.text, response_text: row.response ?? null, context_text: kind === 'rag' ? row.text : null, source: 'studio' };
  return row.id && !String(row.id).startsWith('new') ? api(`/training/${row.id}`, { method: 'PATCH', body }) : api('/training', { method: 'POST', body });
};

// ---- Turns -------------------------------------------------------------------

// Studio mode → API train mode. Strict also pins the temperature to 0.
export const LIVE_MODE = {
  strict: { train_mode: 'off', observe_learning: false, strict_grounding: true, temperature: 0 },
  open: { train_mode: 'off', observe_learning: false },
  training: { train_mode: 'free', temperature: 0.7 },
};

export async function liveTurn({ text, sessionId, contact, mode, signal }) {
  return api('/playground/turn', { method: 'POST', signal, body: { message: text, session_id: sessionId || undefined, contact_number: contact || undefined, overrides: LIVE_MODE[mode] || {}, return_trace: true } });
}

export function sendFeedback(messageId, { rating, correctIntent, note }) {
  const body = { feedback: correctIntent ? 'correction' : rating === 'good' ? 'up' : 'down', note: note || undefined, corrected_intent: correctIntent || undefined };
  return api(`/messages/${encodeURIComponent(messageId)}/feedback`, { method: 'POST', body });
}

const ms = (x) => (x == null ? undefined : Math.round(Number(x)));

// Maps an API turn (/playground/turn) into the studio trace shape used by the
// pipe, inspector, reports and flowchart.
export function mapLiveTurn(r, { input, action, mode, n, sessionId }) {
  const loop = r.outbound?.meta?.loop || {};
  const route = loop.route || {};
  const t = loop.timings || r.timings || {};
  const st = r.trace?.stages || {};
  const tools = r.tool_runs || (r.tool_result ? [r.tool_result] : []);
  const conf = loop.confirmation || {};
  const missing = route.missing_slots || r.analysis?.intent?.missing_slots || [];
  const awaitingRaw = r.awaiting || loop.outcome?.awaiting || null;
  const awaiting = awaitingRaw === 'confirmation' ? 'confirm' : awaitingRaw ? 'slots' : null;
  const guards = loop.guards || [];
  const unverified = loop.grounding_unverified || [];
  const fallback = /fallback/.test(r.intent || '') || route.action === 'fallback';
  const results = st.retrieval?.results || {};
  const hitsOf = (arr) => (arr || []).slice(0, 5).map((h) => ({ id: h.id, intent: h.intent, text: h.user_text || h.text, title: (h.user_text || h.text || '').slice(0, 60), score: +(h.composite_score ?? h.score ?? 0).toFixed(3) }));
  const promoted = hitsOf(results.promoted);
  const byIntent = new Map();
  for (const h of [...promoted, ...hitsOf(results.examples)]) if (h.intent && (!byIntent.has(h.intent) || byIntent.get(h.intent) < h.score)) byIntent.set(h.intent, h.score);
  if (r.intent && !byIntent.has(r.intent)) byIntent.set(r.intent, r.confidence ?? 0);
  const candidates = [...byIntent].map(([intent, score]) => ({ intent, score: intent === r.intent ? Math.max(score, Number(r.confidence) || 0) : score, ex: score, desc: 0, bonus: 0 })).sort((a, b) => b.score - a.score).slice(0, 6);

  const toolCalls = tools.map((x) => ({
    tool: x.tool || x.call?.name, input: x.call?.args || {}, ok: x.ok !== false && x.result?.ok !== false,
    write: /create|cancel|stop|record|update/.test(x.tool || x.call?.name || ''), output: x.result?.data ?? x.result, error: x.result?.error || x.error || null,
    summary: x.result?.message || x.message || (x.ok === false ? 'failed' : 'ok'),
  }));
  const stageFor = (status, detail, time) => ({ status, detail, ms: ms(time) });
  const stages = {
    understand: stageFor('done', `language ${loop.language?.in || r.session?.dialect || '?'}${loop.language && !loop.language.match ? ' (reply language differs)' : ''}; customer lookup`, t.customer),
    plan: stageFor(fallback ? 'warn' : 'done', `${r.intent || 'no intent'} at ${Number(r.confidence ?? route.confidence ?? 0).toFixed(2)} (${route.routed_by || r.prediction?.source || 'classifier'}${loop.models?.classify ? `, ${loop.models.classify}` : ''})`, (t.classify || 0) + (t.retrieve || 0)),
    clarify: awaiting ? stageFor('ask', awaiting === 'confirm' ? `Waiting for a yes before ${conf.tool || 'the write'}` : `Missing ${missing.join(', ') || 'details'}`) : stageFor('done', 'Nothing missing'),
    process: toolCalls.length ? stageFor(toolCalls.some((c) => !c.ok) ? 'fail' : 'done', toolCalls.map((c) => `${c.tool}${c.ok ? '' : ' failed'}`).join(', '), t.agent) : stageFor('skip', 'No tool called', t.agent),
    review: stageFor(unverified.length ? 'warn' : 'done', [guards.length ? `guards: ${guards.join(', ')}` : 'no guard fired', unverified.length ? `unverified: ${unverified.join(', ')}` : ''].filter(Boolean).join('; ')),
    respond: stageFor('done', `${loop.models?.compose || 'composer'}; ${loop.outcome?.reply_length ?? (r.reply || '').length} chars`, t.compose),
    next: stageFor(r.next_intent ? 'done' : 'skip', r.next_intent ? `Next: ${r.next_intent}` : 'No next intent predicted', t.persist),
  };
  const review = [
    ...toolCalls.map((c) => ({ check: `${c.tool} ${c.write ? 'write' : 'read'}`, ok: c.ok })),
    { check: 'Write held until confirmed', ok: !(conf.required && !conf.approved && toolCalls.some((c) => c.write && c.ok)) },
    { check: 'Reply grounded in verified data', ok: !unverified.length, note: unverified.length ? unverified.join(', ') : undefined },
    ...guards.map((g) => ({ check: `Guard: ${g.replace(/_/g, ' ')}`, ok: true })),
  ];
  const it = {
    n: 1, clause: input, prev: r.session?.prev_intent || null, intent: r.intent || null, confidence: r.confidence != null ? Number(r.confidence) : null,
    how: fallback ? 'fallback' : route.routed_by || 'classifier', candidates, stages, slots: r.slots || {}, missing, toolCalls, review,
    used: [...promoted.slice(0, 2).map((h) => ({ store: 'examples', id: h.id, score: h.score })), ...hitsOf(results.knowledge).slice(0, 1).map((h) => ({ store: 'knowledge', id: h.id, score: h.score }))],
    hits: { procedures: [], knowledge: hitsOf(results.knowledge), examples: [...promoted, ...hitsOf(results.examples)].slice(0, 6) },
    procedure: (r.analysis?.intent?.tool_names || []).map((x) => ({ type: 'tool', text: `Call ${x}` })),
  };
  const trace = {
    id: r.outbound?.id || `live_${Date.now()}`, sessionId, n, at: Date.now(), input, action, mode, dialect: loop.language?.in || r.session?.dialect || 'unknown',
    entities: {}, iterations: [it], awaiting, ms: ms(t.total) || 0,
    response: { text: r.reply || r.ai_response || '' },
    ui: { todo: [{ label: titleCase(r.intent || 'reply'), intent: r.intent, status: awaiting ? 'waiting' : toolCalls.some((c) => !c.ok) ? 'failed' : 'done' }] },
    live: { messageId: r.outbound?.id, inboundId: r.inbound?.id, sessionId: r.session_id, traceId: r.trace_id, models: loop.models, timings: t, trainMode: r.train_mode, stage: r.stage },
  };
  if (awaiting === 'slots' && missing.length) trace.ui.slotForm = { title: titleCase(r.intent || 'request'), fields: missing.map((name) => ({ name, label: titleCase(name), required: true, value: r.slots?.[name] ?? '' })) };
  if (awaiting === 'confirm') trace.ui.confirm = { intent: r.intent, title: titleCase(r.intent || 'action'), lines: [toolCalls.find((c) => !c.write)?.summary].filter(Boolean), ok: true, live: true };
  return trace;
}
