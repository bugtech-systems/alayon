// API calls for the Studio's management screens: intents, tools, agent settings,
// models, stores. Shapes follow api/src/routes/{intents,intentStudio,tools,settings,
// models,stores,learning}.js; only the fields the screens use are typed.
import { api } from './client';

/* ── Intents ─────────────────────────────────────────────────────────── */

export const SLOT_TYPES = ['string', 'integer', 'number', 'boolean', 'date', 'phone'] as const;
export type SlotType = (typeof SLOT_TYPES)[number];

export type SlotDef = {
  name: string;
  type: SlotType;
  label: string;
  prompt: string;
  example: string;
  required: boolean;
  description: string;
  min?: number | null;
  max?: number | null;
};

export type IntentRow = {
  id: string;
  name: string;
  scope: string | null;
  description: string | null;
  priority: number | null;
  model_name: string | null;
  system_prompt: string | null;
  response_template: string | null;
  temperature: number | string | null;
  confidence_threshold: number | string | null;
  flow_mode: string | null;
  is_terminal: boolean;
  next_intents: string[] | null;
  exit_prompt: string | null;
  fallback_intent: string | null;
  fallback_message: string | null;
  slot_schema: unknown;
  tool_name: string | null;
  tool_payload_map: Record<string, string> | null;
  requires_tool: boolean;
  confirmation_required: boolean;
  confirmation_template: string | null;
  examples: unknown;
  /** Customer messages that teach the Intent (trained phrasings). `examples` is the same list. */
  phrasings?: string[];
  /** Phrasings still waiting to be trained: they are trained on the next save. */
  untrained_phrasings?: number;
  /** draft: only tests may use it · active: live for customers · retired: switched off. */
  status?: 'draft' | 'active' | 'retired';
  is_active: boolean;
  metadata: Record<string, unknown> | null;
  version: number | null;
  updated_at?: number | string | null;
};

export type IntentCheck = { level: 'error' | 'warning' | 'fixed'; path: string; message: string };

export type IntentVersion = {
  id: string; intent_name: string; version: number; reason: string | null; created_by: string | null; created_at: number | string;
  snapshot?: Partial<IntentRow>;
};

/** One tool definition (api/src/tools/definition.js): every tool, default or the Store's own, is written this way. */
export type ToolDefinition = {
  format: 'alayon.tool/1';
  name: string;
  description: string;
  guidance?: string | null;
  inputs: { type: 'object'; properties: Record<string, { type: 'string' | 'number' | 'boolean'; format?: string; description?: string }>; required: string[] };
  effect: 'read' | 'write';
  /** staff tools are never offered on customer Channels. */
  audience: 'everyone' | 'staff';
  business_types: string[] | null;
  /** A read result this fresh (seconds) is reused instead of calling again. */
  cache_ttl_s: number;
  /** Outputs kept as slots: { slot: 'field.in.result' }. */
  saves: Record<string, string>;
  preview: string | null;
  kind: 'api' | 'sql' | 'mcp' | 'connector';
  config: Record<string, unknown>;
};

export type ToolSpec = {
  name: string;
  description: string;
  mutating: boolean;
  args: Record<string, unknown> | string[] | null;
  requires: string[];
  /** default: an Alayon Studio default tool (Alayon POS API); default_edited: the Store's copy of one; custom: the owner's. */
  source?: 'default' | 'default_edited' | 'platform' | 'custom';
  kind?: ToolDefinition['kind'] | null;
  audience?: ToolDefinition['audience'];
  cache_ttl_s?: number;
  saves?: Record<string, string> | null;
  /** POS business types the tool is offered to; null for every store. */
  business_types?: string[] | null;
  /** The Alayon POS API routes the tool calls, e.g. "GET /catalog". */
  endpoints?: string[];
  preview?: string | null;
};

/** A default tool as this store set it (api GET /tools/defaults, ai_tool_settings). */
export type DefaultTool = ToolSpec & {
  /** False when the store removed it: the agent and intents cannot call it until restored. */
  enabled: boolean;
  /** The description the agent reads; the store's rewrite or the shipped one. */
  description: string;
  shipped_description: string;
  customized: boolean;
  /** The store's note on when to use the tool and how to describe its results. */
  guidance: string | null;
  /** The Store changed the tool itself: its copy runs instead of the shipped one until reset. */
  edited: boolean;
  definition: ToolDefinition | null;
  shipped_definition: ToolDefinition | null;
  updated_at: number | null;
  updated_by: string | null;
};

/** A file of tool definitions (GET /tools/export). */
export type ToolBundle = { format: 'alayon.tools/1'; exported_at: string; tools: ToolDefinition[] };

export type ToolImportResult = {
  ok: boolean;
  dry_run: boolean;
  written: number;
  error?: string;
  tools: { name: string | null; action: 'create' | 'replace' | 'edit_default' | 'same' | 'skip'; problems: string[]; warnings?: string[]; kind?: string; effect?: string }[];
};

export const toolsApi = {
  exportBundle: (names: string[] = []) => api<ToolBundle>(`/tools/export${names.length ? `?names=${encodeURIComponent(names.join(','))}` : ''}`),
  importBundle: (bundle: unknown, dryRun: boolean) =>
    api<ToolImportResult>(`/tools/import?dry_run=${dryRun ? 1 : 0}`, { method: 'POST', body: { bundle } }),
  /** Save the Store's own copy of a default tool. */
  saveDefault: (name: string, definition: unknown) =>
    api<{ tool: unknown }>(`/tools/defaults/${encodeURIComponent(name)}/definition`, { method: 'PUT', body: { definition } }),
  /** Save a custom tool from its definition. */
  saveCustom: (definition: ToolDefinition & { secret?: string | null }) =>
    api<{ tool: unknown }>(`/custom-tools/${encodeURIComponent(definition.name)}`, { method: 'PUT', body: definition }),
};

export const defaultToolsApi = {
  list: (signal?: AbortSignal) => api<{ tools: DefaultTool[]; business_type: string | null }>('/tools/defaults', { signal }),
  save: (name: string, body: { enabled?: boolean; description?: string | null; guidance?: string | null }) =>
    api<{ tool: DefaultTool }>(`/tools/defaults/${encodeURIComponent(name)}`, { method: 'PUT', body }),
  reset: (name: string) => api<{ tool: DefaultTool }>(`/tools/defaults/${encodeURIComponent(name)}`, { method: 'DELETE' }),
};

/** Slot list from the stored column, which older rows keep as strings or a JSON string. */
export function slotsOf(raw: unknown): SlotDef[] {
  let v = raw;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = []; } }
  if (!Array.isArray(v)) return [];
  return v.map((s) => {
    const o = (typeof s === 'string' ? { name: s } : (s ?? {})) as Partial<SlotDef> & { name?: string };
    return {
      name: String(o.name ?? ''),
      type: (SLOT_TYPES as readonly string[]).includes(String(o.type)) ? (o.type as SlotType) : 'string',
      label: String(o.label ?? ''),
      prompt: String(o.prompt ?? ''),
      example: o.example == null ? '' : String(o.example),
      required: o.required === true || (o.required as unknown) === 'true',
      description: String(o.description ?? ''),
      min: o.min ?? null,
      max: o.max ?? null,
    };
  }).filter((s) => s.name);
}

/** Example phrases from the stored column (strings or { text } objects). */
export function examplesOf(raw: unknown): string[] {
  let v = raw;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = []; } }
  if (!Array.isArray(v)) return [];
  return v.map((e) => (typeof e === 'string' ? e : String((e as { text?: string; user_text?: string })?.text ?? (e as { user_text?: string })?.user_text ?? ''))).filter(Boolean);
}

export function toolArgs(t: ToolSpec | undefined): string[] {
  if (!t?.args) return [];
  return Array.isArray(t.args) ? t.args : Object.keys(t.args);
}

export const intentsApi = {
  list: (signal?: AbortSignal) => api<{ data: IntentRow[] }>('/intents?limit=1000', { signal }),
  create: (body: Partial<IntentRow>) => api<{ data?: IntentRow }>('/intents', { method: 'POST', body }),
  update: (id: string, body: Partial<IntentRow>) => api<{ data?: IntentRow }>(`/intents/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
  remove: (id: string) => api(`/intents/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  check: (body: Record<string, unknown>, editing: string | null) =>
    api<{ ok: true; valid: boolean; draft: Record<string, unknown> | null; checks: IntentCheck[] }>('/intents/check', { method: 'POST', body: { ...body, editing } }),
  versions: (name: string) => api<{ rows: IntentVersion[] }>(`/learning/intents/${encodeURIComponent(name)}/versions`),
  restore: (name: string, versionId: string) =>
    api(`/learning/intents/${encodeURIComponent(name)}/versions/${encodeURIComponent(versionId)}/restore`, { method: 'POST', body: {} }),
  tools: () => api<{ tools: ToolSpec[]; business_type?: string | null }>('/tools'),
  exportBundle: (names: string[] = []) =>
    api<IntentBundle>(`/intents/export${names.length ? `?names=${encodeURIComponent(names.join(','))}` : ''}`),
  importBundle: (bundle: unknown, dryRun: boolean) =>
    api<IntentImportResult>('/intents/import', { method: 'POST', body: { bundle, dry_run: dryRun } }),
};

/** The file Intents are exported to and imported from (api/src/intents/intent.js). */
export type IntentBundle = {
  format: 'alayon.intent-bundle';
  version: number;
  exported_at: string;
  intents: (Partial<IntentRow> & { name: string })[];
  tools: { name: string; source: 'custom' | 'default'; kind?: string }[];
};

export type IntentImportResult = {
  ok: true;
  dry_run: boolean;
  created: number;
  intents: { name: string; action: 'create' | 'skip'; problems: string[]; warnings: string[] }[];
};

/* ── Agent settings (one row per store) ──────────────────────────────── */

export type AgentSettings = {
  enabled: boolean | null;
  auto_respond: boolean | null;
  train_mode: string | null;
  temperature: number | string | null;
  max_response_length: number | null;
  response_style: string | null;
  fallback_message: string | null;
  handoff_guidance: string | null;
  confidence_threshold: number | string | null;
  ambiguity_gap: number | string | null;
  rag_examples: number | null;
  rag_neighbors: number | null;
  rag_min_score: number | string | null;
  default_model: string | null;
  embed_model: string | null;
  classify_model?: string | null;
  extract_model?: string | null;
  agent_model?: string | null;
  compose_model?: string | null;
  fallback_model_id?: string | null;
  metadata: Record<string, unknown> | null;
  /** The agent profile (api langchain/agentProfile.js); inferred from the numbers until first saved. */
  profile?: AgentProfile;
  profile_inferred?: boolean;
};

export type AgentProfile = {
  name: string; role: string;
  tone: 'warm' | 'neutral' | 'formal';
  language: 'match' | 'taglish' | 'filipino' | 'english';
  length: 'short' | 'medium' | 'detailed';
  creativity: 'precise' | 'balanced' | 'expressive';
  understanding: 'strict' | 'balanced' | 'exploratory';
  when_unsure: 'handoff' | 'ask' | 'fallback';
  notes: string;
};

export type ProfilePreview = {
  ok: boolean; message_id: string; customer_text: string | null; original: string; preview: string;
  ms: number; flags: string[];
  settings: { temperature: number; max_response_length: number; confidence_threshold: number; ambiguity_gap: number; rag_min_score: number; response_style: string };
};

export const settingsApi = {
  get: () => api<{ data?: AgentSettings } & Partial<AgentSettings>>('/settings'),
  patch: (body: Partial<AgentSettings>) => api('/settings', { method: 'PATCH', body }),
  /** One stored reply written again with an unsaved profile; nothing is saved. */
  preview: (profile: AgentProfile, messageId?: string) => api<ProfilePreview>('/settings/preview', { method: 'POST', body: { profile, message_id: messageId } }),
  trainMode: (mode: 'off' | 'guided' | 'free') => api('/learning/train-mode', { method: 'PUT', body: { train_mode: mode } }),
};

/** /settings answers either { data } or the row itself, depending on the route version. */
export function settingsRow(r: ({ data?: AgentSettings } & Partial<AgentSettings>) | undefined): Partial<AgentSettings> {
  if (!r) return {};
  return (r.data ?? r) as Partial<AgentSettings>;
}

/* ── The store's AI server (api/src/routes/aiEndpoint.js) ──────────────── */

export type AiEndpoint = { url: string | null; effective_url: string; default_url: string; source: 'store' | 'server'; provider: 'ollama' };
export type AiProbe = { url: string; ok: boolean; kind: 'ollama' | 'health' | null; models: Array<{ name: string; size: number | null; family: string | null }>; ms: number; error?: string };

export const aiEndpointApi = {
  get: () => api<AiEndpoint>('/settings/ai-endpoint'),
  save: (url: string | null) => api<AiEndpoint>('/settings/ai-endpoint', { method: 'PUT', body: { url } }),
  test: (url: string | null) => api<AiProbe>('/settings/ai-endpoint/test', { method: 'POST', body: { url } }),
};

/* ── POS connection: the agent's POS account in the open store ───────── */

export type PosConnection = {
  ok: true; enabled: boolean; tenant_id?: string; store_id: string | null;
  account?: 'store' | 'shared' | null; agent_email?: string | null;
  last_ok_at?: number | null; last_error?: string | null;
  check?: { ok: boolean; code?: string | null; error?: string; store?: { slug: string; name: string; type?: string } | null };
};

export const posConnectionApi = {
  get: () => api<PosConnection>('/pos/connection'),
  connect: (body: { email: string; password?: string; pin?: string }) =>
    api<PosConnection>('/pos/connection', { method: 'POST', body }),
};

/* ── Models and tools ─────────────────────────────────────────────────── */

export type ModelRow = {
  id: string; name: string; model_name?: string; scope?: string | null; role?: string; is_active: boolean; is_default?: boolean;
  temperature?: number; description?: string; family?: string; parameter_size?: string; quantization_level?: string;
  size?: number; source?: string; example_count?: number; installed?: boolean;
  system_prompt?: string | null; default_params?: Record<string, unknown>;
};

export type ModelsDetailed = { default_model?: string | null; embed_model?: string | null; installed_tags?: string[]; models: ModelRow[]; ollama_error?: string | null };

/** One thing a tool call did: a POS API request, a SQL query or an HTTP call. */
export type ToolStep = {
  kind: 'pos' | 'sql' | 'http' | string; at_ms?: number; ms?: number; method?: string; path?: string; url?: string;
  status?: number | null; rows?: number; query?: string; params?: string[]; error?: string; code?: string | null;
};

export type ToolAuditRow = {
  id: string; tool: string; phase?: string | null; actor?: string | null; actor_role?: string | null; channel?: string | null;
  ok: boolean; error?: string | null; duration_ms?: number | null; created_at: number | string;
  args?: Record<string, unknown> | null; session_id?: string | null; source?: string | null; message?: string | null;
  result?: unknown; steps?: ToolStep[] | null; idempotency_key?: string | null;
};

export type ToolAuditFilter = { tool?: string; channel?: string; ok?: 'true' | 'false'; session_id?: string; q?: string; before?: number };

/** What a tool call from Studio's Test panel returned (api/src/tools/guard.js). */
export type ToolRunResult = {
  ok: boolean; phase?: string; message?: string | null; data?: unknown; steps?: ToolStep[]; duration_ms?: number; error?: string | null;
  confirm_token?: string; requires_confirm_text?: string | null; warnings?: string[]; args?: Record<string, unknown>;
};

export const modelsApi = {
  list: (signal?: AbortSignal) => api<ModelsDetailed>('/models/detailed', { signal }),
  update: (id: string, body: Partial<Pick<ModelRow, 'is_active' | 'temperature' | 'description'>>) => api(`/models/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
  testChat: (model: string, message: string, system?: string, signal?: AbortSignal) =>
    api<{ model: string; done: boolean; message: { role: string; content: string } }>('/models/test-chat', {
      method: 'POST', signal, body: { model, system, messages: [{ role: 'user', content: message }] },
    }),
  toolAudit: (filter: ToolAuditFilter = {}, signal?: AbortSignal) => {
    const qs = new URLSearchParams({ limit: '100' });
    for (const [k, v] of Object.entries(filter)) if (v !== undefined && v !== '') qs.set(k, String(v));
    return api<{ rows: ToolAuditRow[]; tools?: string[] }>(`/tools/audit/recent?${qs}`, { signal });
  },
  /** Run a read tool, or commit a previewed write (confirm_token + idempotency_key). Logged as channel "studio". */
  runTool: (name: string, args: Record<string, unknown>, confirm?: { confirm_token: string; idempotency_key: string; confirm_text?: string }) =>
    api<ToolRunResult>(`/tools/${encodeURIComponent(name)}/run`, { method: 'POST', body: { args, client: 'studio', ...(confirm || {}) } }),
  /** Preview a write tool: a confirm token for the same args, nothing written yet. */
  previewTool: (name: string, args: Record<string, unknown>) =>
    api<ToolRunResult>(`/tools/${encodeURIComponent(name)}/preview`, { method: 'POST', body: { args, client: 'studio' } }),
};

/* ── Models by pipeline role (api/src/routes/modelRoles.js) ──────────── */

export type ModelRoleKey = 'classify' | 'extract' | 'agent' | 'compose' | 'embed';
export type ModelRole = {
  key: ModelRoleKey; label: string; stage: string; empty_label: string; needs_tools: boolean; owner_only: boolean;
  value: string | null;
  /** The model the role runs on now, following the fallbacks when value is empty. */
  effective: string | null;
  median_ms: number | null; samples: number;
};
export type ModelOption = { name: string; model_name: string; registered: boolean; installed: boolean; tool_calling: boolean | null; size: number | null };
export type ModelRoles = { roles: ModelRole[]; options: { chat: ModelOption[]; embed: ModelOption[] }; ollama_error: string | null };
export type RoleTest = { ok: boolean; model: string; ms: number; reply?: string; error?: string };

export const modelRolesApi = {
  list: (signal?: AbortSignal) => api<ModelRoles>('/models/roles', { signal }),
  set: (role: ModelRoleKey, model: string | null) => api<{ ok: boolean; value: string | null }>(`/models/roles/${role}`, { method: 'PUT', body: { model } }),
  test: (role: ModelRoleKey, model?: string) => api<RoleTest>(`/models/roles/${role}/test`, { method: 'POST', body: model ? { model } : {} }),
};

/* ── Stores (copy training, business templates) ─────────────────────── */

export type StoreOverview = {
  tenant_id: string; name: string; role: string; current: boolean;
  business_type: string | null; template_tenant: string | null;
  intents: { active: number; total?: number } | null;
  training: { active: number; promoted: number } | null;
};
export type BusinessTemplate = { tenant_id: string; name: string | null; business_type: string | null; saved_from: string | null; saved_at: number | string | null };
export type CopyResult = { intents_created: number; intents_updated: number; training_added: number; training_skipped: number };

export const storesApi = {
  overview: () => api<{ stores: StoreOverview[] }>('/stores/overview'),
  copy: (body: { from_tenant: string; to_tenant: string; intents?: 'all'; training?: boolean }) =>
    api<CopyResult>('/stores/copy', { method: 'POST', body }),
  templates: () => api<{ templates: BusinessTemplate[]; business_types: { business_type: string; template_tenant: string }[] }>('/stores/templates'),
  saveTemplate: (from_tenant: string, replace = false) =>
    api<{ business_type: string; tenant_id?: string }>('/stores/templates', { method: 'POST', body: { from_tenant, replace } }),
};
