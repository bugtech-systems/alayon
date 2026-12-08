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
  is_active: boolean;
  metadata: Record<string, unknown> | null;
  version: number | null;
  status?: string | null;
  updated_at?: number | string | null;
};

export type IntentCheck = { level: 'error' | 'warning' | 'fixed'; path: string; message: string };

export type IntentVersion = {
  id: string; intent_name: string; version: number; reason: string | null; created_by: string | null; created_at: number | string;
  snapshot?: Partial<IntentRow>;
};

export type ToolSpec = {
  name: string;
  description: string;
  mutating: boolean;
  args: Record<string, unknown> | string[] | null;
  requires: string[];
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
  tools: () => api<{ tools: ToolSpec[] }>('/tools'),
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
  metadata: Record<string, unknown> | null;
};

export const settingsApi = {
  get: () => api<{ data?: AgentSettings } & Partial<AgentSettings>>('/settings'),
  patch: (body: Partial<AgentSettings>) => api('/settings', { method: 'PATCH', body }),
  trainMode: (mode: 'off' | 'guided' | 'free') => api('/learning/train-mode', { method: 'PUT', body: { train_mode: mode } }),
};

/** /settings answers either { data } or the row itself, depending on the route version. */
export function settingsRow(r: ({ data?: AgentSettings } & Partial<AgentSettings>) | undefined): Partial<AgentSettings> {
  if (!r) return {};
  return (r.data ?? r) as Partial<AgentSettings>;
}

/* ── Models and tools ─────────────────────────────────────────────────── */

export type ModelRow = {
  id: string; name: string; model_name?: string; scope?: string | null; role?: string; is_active: boolean; is_default?: boolean;
  temperature?: number; description?: string; family?: string; parameter_size?: string; quantization_level?: string;
  size?: number; source?: string; example_count?: number; installed?: boolean;
};

export type ModelsDetailed = { default_model?: string | null; embed_model?: string | null; models: ModelRow[]; ollama_error?: string | null };

export type ToolAuditRow = {
  id: string; tool: string; phase?: string | null; actor?: string | null; actor_role?: string | null; channel?: string | null;
  ok: boolean; error?: string | null; duration_ms?: number | null; created_at: number | string;
};

export const modelsApi = {
  list: (signal?: AbortSignal) => api<ModelsDetailed>('/models/detailed', { signal }),
  update: (id: string, body: Partial<Pick<ModelRow, 'is_active' | 'temperature' | 'description'>>) => api(`/models/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
  testChat: (model: string, message: string, system?: string, signal?: AbortSignal) =>
    api<{ model: string; done: boolean; message: { role: string; content: string } }>('/models/test-chat', {
      method: 'POST', signal, body: { model, system, messages: [{ role: 'user', content: message }] },
    }),
  toolAudit: (signal?: AbortSignal) => api<{ rows: ToolAuditRow[] }>('/tools/audit/recent?limit=100', { signal }),
};

/* ── Stores ───────────────────────────────────────────────────────────── */

export type StoreOverview = {
  tenant_id: string; name: string; role: string; current: boolean;
  pos_store_id: string | null; pos_store_slug: string | null; business_type: string | null; template_tenant: string | null;
  agent: { enabled: boolean | null; auto_respond?: boolean | null; train_mode: string | null };
  intents: { active: number; total?: number } | null;
  training: { active: number; promoted: number } | null;
  last_7_days: { turns: number; sessions: number; fallback?: number; guarded?: number; p50_ms: number | null; fallback_rate: number | null };
  last_scenario_run: { id: string; pass_rate: number | null; hard_rate?: number | null; started_at: number; status?: string } | null;
};

export const storesApi = {
  overview: () => api<{ stores: StoreOverview[] }>('/stores/overview'),
  copy: (body: { from_tenant: string; to_tenant: string; intents?: 'all' | string[]; training?: boolean }) =>
    api<{ intents_created: number; intents_updated: number; training_added: number; training_skipped: number }>('/stores/copy', { method: 'POST', body }),
};
