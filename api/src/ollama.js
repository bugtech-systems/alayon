import { config } from './config.js';
import { one, withTenant, currentTenant } from './db.js';
import { aiBaseUrl, setAiUrlLoader } from './ai/endpoint.js';

// Each store may point its agent at its own Ollama-compatible server (Settings > AI server).
setAiUrlLoader(async (tenant) => (await withTenant(tenant, () =>
  one(`SELECT ai_base_url FROM ai_settings WHERE tenant_id = app_tenant() LIMIT 1`)))?.ai_base_url || null);
/** The AI server for the store in context, or OLLAMA_BASE_URL. */
const base = () => aiBaseUrl(currentTenant());



export const CHAT_MODEL = config.ollama.chatModel;
/* ────────────────────────────────────────────────────────── */
/*  Trace flags                                                */
/* ────────────────────────────────────────────────────────── */

const TRACE = {
  verbose:        config.trace?.verbose        ?? process.env.AI_TRACE_VERBOSE === '1',
  prompts:        config.trace?.includePrompts ?? process.env.AI_TRACE_PROMPTS === '1',
  rawOutputs:     config.trace?.includeRawOutputs ?? process.env.AI_TRACE_RAW === '1',
  maxPromptChars: Number(process.env.AI_TRACE_MAX_CHARS || 4000),
};

/* ────────────────────────────────────────────────────────── */
/*  Logger                                                     */
/* ────────────────────────────────────────────────────────── */

let _callSeq = 0;
function nextCallId(prefix = 'call') {
  _callSeq = (_callSeq + 1) % 1_000_000;
  return `${prefix}_${Date.now().toString(36)}_${_callSeq.toString(36)}`;
}

function emit(level, event, payload = {}) {
  const line = { event, ...payload };
  try {
    if (level === 'error')      console.error('[ollama]', JSON.stringify(line));
    else if (level === 'warn')  console.warn ('[ollama]', JSON.stringify(line));
    else if (level === 'debug') { if (TRACE.verbose) console.log('[ollama]', JSON.stringify(line)); }
    // else                        console.log ('[ollama]', JSON.stringify(line));
  } catch {
    // Never let a logger crash the process.
    try { console.log('[ollama]', event, payload); } catch {}
  }
}

const log = {
  info:  (event, payload) => emit('info',  event, payload),
  warn:  (event, payload) => emit('warn',  event, payload),
  debug: (event, payload) => emit('debug', event, payload),
  error: (event, payload) => emit('error', event, payload),
};

/* ────────────────────────────────────────────────────────── */
/*  Payload shaping helpers                                    */
/* ────────────────────────────────────────────────────────── */

function truncate(v, n = TRACE.maxPromptChars) {
  if (v == null) return null;
  const s = String(v);
  return s.length > n ? s.slice(0, n) + `…[+${s.length - n} chars]` : s;
}

/** Summarize Ollama usage stats returned in the final chunk. */
function summarizeUsage(resp) {
  if (!resp || typeof resp !== 'object') return null;
  return {
    prompt_eval_count: resp.prompt_eval_count ?? null,
    eval_count:        resp.eval_count        ?? null,
    total_duration_ns: resp.total_duration    ?? null,
    load_duration_ns:  resp.load_duration     ?? null,
  };
}

/** Best-effort raw message extraction from an Ollama chat response. */
function extractMessage(resp) {
  if (!resp) return null;
  if (typeof resp === 'string') return resp;
  if (resp.message?.content) return resp.message.content;
  if (resp.response) return resp.response;
  return null;
}

/* ────────────────────────────────────────────────────────── */
/*  Low-level request (non-AI endpoints)                       */
/* ────────────────────────────────────────────────────────── */

function _logError(scope, err, extra = {}) {
  log.error(`${scope}.error`, {
    message: err?.message,
    status:  err?.status,
    body:    err?.body,
    name:    err?.name,
    code:    err?.code,
    ...extra,
  });
}

async function _request(path, {
  method = 'POST',
  body,
  timeoutMs = 120_000,
  scope = 'request',
} = {}) {
  const callId = nextCallId(scope);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const startedAt = Date.now();

  log.info(`${scope}.start`, {
    call_id: callId,
    method,
    path,
    timeout_ms: timeoutMs,
    body_keys: body && typeof body === 'object' ? Object.keys(body) : null,
  });

  try {
    const res = await fetch(`${await base()}${path}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });

    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* keep text */ }

    const elapsedMs = Date.now() - startedAt;

    if (!res.ok) {
      const err = new Error(json?.error || text || `HTTP ${res.status}`);
      err.status = res.status;
      err.body = json;
      _logError(scope, err, { call_id: callId, path, method, elapsed_ms: elapsedMs });
      throw err;
    }

    log.info(`${scope}.done`, {
      call_id: callId,
      path,
      method,
      status: res.status,
      elapsed_ms: elapsedMs,
    });

    return json;
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    if (err?.name === 'AbortError') {
      _logError(scope, err, {
        call_id: callId, path, method,
        reason: 'timeout', timeout_ms: timeoutMs, elapsed_ms: elapsedMs,
      });
    } else if (!err.status) {
      _logError(scope, err, {
        call_id: callId, path, method,
        reason: 'network', elapsed_ms: elapsedMs,
      });
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/* ────────────────────────────────────────────────────────── */
/*  Timeout helper                                             */
/* ────────────────────────────────────────────────────────── */

async function withTimeout(fn, ms, label, callId) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fn(ctrl.signal);
  } catch (err) {
    if (err.name === 'AbortError') {
      const e = new Error(`[ollama] ${label} timed out after ${ms}ms`);
      e.code = 'OLLAMA_TIMEOUT';
      e.call_id = callId;
      e.timeout_ms = ms;
      throw e;
    }
    throw err;
  } finally {
    clearTimeout(t);
  }
}



/* ────────────────────────────────────────────────────────── */
/*  Chat                                                       */
/* ────────────────────────────────────────────────────────── */

/**
 * Ollama rejects a numeric option sent as a string ("option \"temperature\" must be of type
 * float32"). Postgres returns NUMERIC columns (ai_intents.temperature, model rows) as strings,
 * so every option goes through here: numeric strings become numbers, null/undefined/NaN go.
 */
export function ollamaOptions(options = {}) {
  const out = {};
  for (const [key, value] of Object.entries(options || {})) {
    if (value === null || value === undefined) continue;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      out[key] = Number(value);
    } else if (typeof value === 'number' && !Number.isFinite(value)) {
      continue;
    } else {
      out[key] = value;
    }
  }
  return out;
}

export async function chat({ model, messages, tools, format, options = {} }) {
  const callId = nextCallId('chat');
  const startedAt = Date.now();

  const resolvedModel = model || config.ollama.chatModel;

  const body = {
    model: resolvedModel,
    messages,
    stream: false,
    options: ollamaOptions({
      temperature: options.temperature ?? 0.3,
      num_predict: options.num_predict ?? 1000,
    }),
  };
  if (tools?.length) body.tools = tools;
  if (format) body.format = format;

  /* ─── Request summary ─────────────────────────────────── */
  const systemMessages = (messages || []).filter((m) => m.role === 'system');
  const userMessages   = (messages || []).filter((m) => m.role === 'user');
  const otherMessages  = (messages || []).filter(
    (m) => m.role !== 'system' && m.role !== 'user'
  );


  try {
    const resp = await withTimeout(async (signal) => {
      const res = await fetch(`${await base()}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const bodyText = await res.text();
        const err = new Error(`[ollama] chat ${res.status}: ${bodyText}`);
        err.status = res.status;
        err.body = bodyText;
        throw err;
      }
      return res.json();
    }, config.ollama.chatTimeoutMs, 'chat', callId);

    const elapsedMs = Date.now() - startedAt;
    const rawMessage = extractMessage(resp);
    const usage = summarizeUsage(resp);


    log.debug('chat.done', {
      call_id: callId,
      model: resolvedModel,
      elapsed_ms: elapsedMs,
      usage,
      response_chars: rawMessage ? rawMessage.length : 0,
      has_tool_calls: Array.isArray(resp?.message?.tool_calls) && resp.message.tool_calls.length > 0,
    });

    return resp;
  } catch (err) {
    const elapsedMs = Date.now() - startedAt;
    log.error('chat.failed', {
      call_id: callId,
      model: resolvedModel,
      message: err?.message,
      status: err?.status,
      code: err?.code,
      timeout_ms: err?.timeout_ms || null,
      elapsed_ms: elapsedMs,
      // Echo the system prompt when the call fails so the failure is debuggable.
      system: TRACE.prompts
        ? systemMessages.map((m) => truncate(m.content, TRACE.maxPromptChars))
        : undefined,
      user: TRACE.prompts
        ? userMessages.map((m) => truncate(m.content, TRACE.maxPromptChars))
        : undefined,
    });
    throw err;
  }
}

/* ────────────────────────────────────────────────────────── */
/*  Model registry helpers                                     */
/* ────────────────────────────────────────────────────────── */

/** List all installed models via /api/tags. */
export async function listModels() {
  const json = await _request('/api/tags', {
    method: 'GET',
    timeoutMs: 10_000,
    scope: 'listModels',
  });
  return Array.isArray(json?.models) ? json.models : [];
}

export const listLocal = listModels;

/** Pull a base model from Ollama's hub. */
export async function pullModel(tag) {
  log.info('pullModel.start', { tag });
  const out = await _request('/api/pull', {
    method: 'POST',
    body: { name: tag, stream: false },
    timeoutMs: 300_000,
    scope: 'pull',
  });
  log.info('pullModel.done', { tag, status: out?.status || 'ok' });
  return out;
}

/** Build a derived model (Modelfile-style). */
export async function createModel({
  model,
  from,
  system,
  parameters,
  stream = false,
}) {
  if (!model) throw new Error('createModel: model is required');
  if (!from)  throw new Error('createModel: from (base model) is required');

  const body = { model, from, stream: !!stream };
  if (system && system.trim()) body.system = system;
  if (parameters && Object.keys(parameters).length) body.parameters = parameters;

  log.info('createModel.start', {
    model,
    from,
    has_system: !!body.system,
    system_chars: body.system?.length || 0,
    parameter_keys: body.parameters ? Object.keys(body.parameters) : [],
  });

  if (TRACE.prompts && body.system) {
    log.info('createModel.system', {
      model,
      system: truncate(body.system, TRACE.maxPromptChars),
    });
  }

  const out = await _request('/api/create', {
    method: 'POST',
    body,
    timeoutMs: 300_000,
    scope: 'create',
  });

  log.info('createModel.done', { model, status: out?.status || 'ok' });
  return out;
}

/** Show a model's Modelfile, template, parameters, etc. */
export async function show(model) {
  log.info('show.start', { model });
  const out = await _request('/api/show', {
    method: 'POST',
    body: { model },
    timeoutMs: 10_000,
    scope: 'show',
  });
  log.info('show.done', {
    model,
    has_template: !!out?.template,
    has_system: !!out?.system,
    parameter_keys: out?.parameters ? Object.keys(out.parameters) : [],
  });
  if (TRACE.prompts && out?.system) {
    log.info('show.system', { model, system: truncate(out.system, TRACE.maxPromptChars) });
  }
  return out;
}

/** Delete a model. Best-effort — returns null on failure. */
export async function remove(model) {
  log.info('remove.start', { model });
  try {
    const out = await _request('/api/delete', {
      method: 'DELETE',
      body: { model },
      timeoutMs: 15_000,
      scope: 'remove',
    });
    log.info('remove.done', { model });
    return out;
  } catch (err) {
    log.warn('remove.failed', { model, message: err?.message });
    return null;
  }
}

/* ────────────────────────────────────────────────────────── */
/*  Public trace controls                                      */
/* ────────────────────────────────────────────────────────── */

export const trace = {
  get flags() {
    return { ...TRACE };
  },
  setFlags(patch = {}) {
    Object.assign(TRACE, patch);
    log.info('trace.flags_updated', TRACE);
  },
};


export async function generate({ model, system, prompt, temperature = 0.2, format = null, options = {} }) {
  const t0 = Date.now();
  const body = {
    model,
    system,
    prompt,
    stream: false,
    options: ollamaOptions({ temperature, ...options }),
  };
  if (format) body.format = format;


  const res = await fetch(`${await base()}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`ollama.generate ${res.status}: ${await res.text()}`);
  const json = await res.json();
  return {
    text: json.response || '',
    model,
    latency_ms: Date.now() - t0,
    usage: {
      prompt_tokens: json.prompt_eval_count || 0,
      completion_tokens: json.eval_count || 0,
    },
  };
}

export async function embed(text, model = null) {
  const t0 = Date.now();
  const useModel = model || config.embedModel;
  const res = await fetch(`${await base()}/api/embeddings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: useModel, prompt: text }),
  });
  if (!res.ok) throw new Error(`ollama.embed ${res.status}: ${await res.text()}`);
  const json = await res.json();
  return {
    vector: json.embedding || [],
    model: useModel,
    latencyMs: Date.now() - t0,
  };
}

export async function embedBatch(texts, model = null) {
  const out = [];
  for (const t of texts) {
    out.push(await embed(t, model));
  }
  return out;
}
