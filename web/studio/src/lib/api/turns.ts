// Chat view and Playground calls, with the response shapes the Studio reads.
// Turn responses are large and evolve with the agent, so only the fields the
// UI relies on are typed; the rest stays available as unknown for the Logs tab.
import { z } from 'zod';
import { api } from './client';

/* ── Chat view (/chat-view/*): messages and up/down ratings only ─────────── */

export const ChatMessage = z.object({
  id: z.string(),
  direction: z.enum(['in', 'out']),
  message: z.string().nullable(),
  created_at: z.number(),
  rating: z.enum(['up', 'down']).nullable(),
  follow_up: z.object({ awaiting: z.string().nullable().optional(), requested_slots: z.array(z.string()).optional() }).nullish(),
});
export type ChatMessage = z.infer<typeof ChatMessage>;

const ChatTurnResponse = z.object({
  ok: z.literal(true),
  session_id: z.string().nullable(),
  inbound: ChatMessage.nullable(),
  outbound: ChatMessage.nullable(),
  reply: z.string(),
  awaiting: z.enum(['confirmation', 'answer']).nullable(),
});
export type ChatTurnResponse = z.infer<typeof ChatTurnResponse>;

export const chatView = {
  turn: (body: { message: string; session_id?: string | null; contact_number?: string | null }, signal?: AbortSignal) =>
    api('/chat-view/turn', { method: 'POST', body, signal }, ChatTurnResponse),
  messages: (sessionId: string) =>
    api(`/chat-view/session/${encodeURIComponent(sessionId)}/messages`, {}, z.object({ ok: z.literal(true), messages: z.array(ChatMessage) })),
  details: (sessionId: string, signal?: AbortSignal) =>
    api<{ session: {
      id: string; current_intent: string | null; current_scope: string | null; awaiting: string | null;
      slots: Record<string, unknown> | null; customer_id: string | null; contact_number: string | null;
      context: unknown; customer: unknown;
    } }>(`/chat-view/session/${encodeURIComponent(sessionId)}/details`, { signal }),
  rate: (messageId: string, rating: 'up' | 'down') =>
    api(`/chat-view/messages/${encodeURIComponent(messageId)}/rate`, { method: 'POST', body: { rating } },
      z.object({ ok: z.literal(true), rating: z.enum(['up', 'down']), sent_to_review: z.boolean() })),
  /** Ask again for the latest reply; the API rewinds the session and refuses replies that wrote to the POS. */
  regenerate: (messageId: string, signal?: AbortSignal) =>
    api(`/chat-view/messages/${encodeURIComponent(messageId)}/regenerate`, { method: 'POST', body: {}, signal },
      ChatTurnResponse.extend({ replaced: z.array(z.string()) })),
};

/* ── Playground ───────────────────────────────────────────────────────── */

/** The AI mode a Playground turn runs in (docs/architecture.md, "Studio modes"). */
export type AiMode = 'strict' | 'open' | 'training';

export const AI_MODES: Record<AiMode, { label: string; help: string; overrides: Overrides }> = {
  strict: { label: 'Strict', help: 'Requires a confident intent and matching training data. Asks for clarification when evidence is weak.', overrides: { train_mode: 'off', observe_learning: false, strict_grounding: true, temperature: 0 } },
  open: { label: 'Open', help: 'Picks from the intent catalog without drafting new intents or procedures.', overrides: { train_mode: 'off', observe_learning: false } },
  training: { label: 'Training', help: 'Explores close candidates with more varied responses; weak matches become proposals.', overrides: { train_mode: 'free', temperature: 0.7 } },
};

/** Per-turn overrides. Staff may send the first group; the API drops the model keys for non-admins. */
export type Overrides = {
  train_mode?: 'off' | 'free';
  strict_grounding?: boolean;
  observe_learning?: boolean;
  temperature?: number;
  scope?: string;
  skip_tools?: boolean;
  max_iterations?: number;
  classify_model?: string;
  compose_model?: string;
};

export type LoopRecord = {
  channel?: string | null;
  timings?: Record<string, number | null>;
  route?: {
    intent?: string | null; classifier_intent?: string | null; action?: string | null; confidence?: number | null;
    routed_by?: string | null; notes?: string | null; flow_mode?: string | null; allowed_intents?: number | null;
    scope?: string | null; missing_slots?: string[] | null; explicit_slots?: Record<string, unknown> | null;
  };
  retrieval?: { promoted?: number; knowledge?: number; examples?: number; top_promoted_score?: number | null; top_hint?: string | null };
  models?: { classify?: string | null; compose?: string | null; compose_primary?: string | null };
  tools?: Array<{ tool: string | null; ok: boolean; write: boolean; error: string | null; code?: string | null; ms?: number | null }>;
  agent_iterations?: number | null;
  confirmation?: { required?: boolean; awaiting?: boolean; approved?: boolean; decision?: string | null; tool?: string | null };
  guards?: string[];
  grounding_unverified?: string[];
  outcome?: { stage?: string | null; awaiting?: string | null; reply_length?: number; requested_slots?: string[] };
  language?: { in?: string; out?: string; match?: boolean | null };
  /** Ids of the memory that shaped the reply (api memory/prompt.js memoryUsed). */
  memory?: { procedure?: { id: string; intent: string; version: number } | null; facts?: string[]; examples?: string[]; phrasings?: string[] } | null;
  /** Catalog price check on the reply; replaced means the price list was sent instead. */
  price_check?: { ok: boolean; wrong: number; replaced: boolean } | null;
};

export type RetrievalHit = {
  id?: string; intent?: string | null; kind?: string; user_text?: string; response_text?: string | null; context_text?: string | null;
  text?: string; score?: number; composite_score?: number; similarity?: number;
};

export type ToolRun = {
  tool?: string; call?: { name?: string; args?: Record<string, unknown> }; ok?: boolean;
  result?: { ok?: boolean; data?: unknown; message?: string; error?: string } & Record<string, unknown>;
  error?: string | null; ms?: number; write?: boolean;
};

export type ApiMessage = {
  id: string; session_id?: string; parent_id?: string | null; direction: 'in' | 'out'; message: string | null; intent?: string | null; stage?: string | null;
  created_at: number | string;
  meta?: { loop?: LoopRecord; customer_snapshot?: Record<string, unknown> | null; feedback?: string; prediction?: { intent?: string | null; source?: string }; [k: string]: unknown } | null;
};

export type SessionRow = {
  id: string; contact_number?: string | null; customer_id?: string | null; dialect?: string;
  current_intent?: string | null; current_scope?: string | null; prev_intent?: string | null;
  next_intent?: string | null; next_scope?: string | null;
  slots?: Record<string, unknown>; flow_state?: Record<string, unknown>; awaiting?: string | null;
  pending_action?: { intent?: string; tool?: string; args?: Record<string, unknown>; summary?: string; expires_at?: number } | null;
  turn_count?: number; last_confidence?: number | string | null; last_active_at?: number | string | null;
  train_mode?: string | null; tags?: string[];
};

export type PlaygroundTurn = {
  ok: boolean;
  error?: string;
  session_id: string | null;
  session?: SessionRow;
  inbound?: ApiMessage;
  outbound?: ApiMessage;
  reply?: string;
  intent?: string | null;
  next_intent?: string | null;
  scope?: string | null;
  stage?: string | null;
  awaiting?: string | null;
  confidence?: number | null;
  slots?: Record<string, unknown>;
  tool_runs?: ToolRun[];
  train_mode?: string;
  prediction?: { source?: string } & Record<string, unknown>;
  analysis?: Record<string, unknown> | null;
  trace?: { stages?: Record<string, Record<string, unknown> & { latency_ms?: number }> } & Record<string, unknown>;
  timings?: Record<string, number>;
  trace_id?: string;
  held_for_review?: boolean;
};

/** A memory record a rated reply used, with its rating counts and (examples only) retrieval weight before and after. */
export type LearnedItem = {
  id: string; store: 'procedure' | 'knowledge' | 'example' | 'phrasing'; label: string;
  used: number; good: number; bad: number; weight_before: number | null; weight_after: number | null; changed: boolean;
};

export type PosCustomer = {
  id: string; first_name: string; phone: string | null; email?: string | null;
  session_count: number; last_active_at: number | null; last_intent: string | null; total_turns: number;
};

export type IntentOption = { id: string; name: string; scope: string; description?: string | null };

export type ModelOption = { id: string; name: string; model_name: string; role: string; is_active: boolean };

export const playground = {
  turn: (body: { message: string; session_id?: string | null; contact_number?: string | null; overrides?: Overrides }, signal?: AbortSignal) =>
    api<PlaygroundTurn>('/playground/turn', { method: 'POST', body: { ...body, return_trace: true }, signal }),
  customers: (q: string) =>
    api<{ customers: PosCustomer[]; source?: string }>(`/playground/customers?limit=50${q ? `&q=${encodeURIComponent(q)}` : ''}`),
  intents: () => api<{ intents: IntentOption[] }>('/playground/intents'),
  models: () => api<{ models: ModelOption[] }>('/playground/models'),
  context: (sessionId: string) =>
    api<{ session: SessionRow; messages: ApiMessage[] }>(`/playground/session/${encodeURIComponent(sessionId)}/context`),
  patchSession: (sessionId: string, patch: Partial<Pick<SessionRow, 'current_intent' | 'current_scope' | 'awaiting' | 'slots' | 'pending_action'>>) =>
    api<{ session: SessionRow }>(`/playground/session/${encodeURIComponent(sessionId)}`, { method: 'PATCH', body: patch }),
  reset: (sessionId: string) => api(`/sessions/${encodeURIComponent(sessionId)}/reset`, { method: 'POST', body: {} }),
  feedback: (messageId: string, body: { feedback: 'up' | 'down' | 'correction'; corrected_intent?: string | null; corrected_reply?: string | null; note?: string | null }) =>
    api<{ ok: true; id: string; proposal_id: string | null; learned?: LearnedItem[]; annotation: { corrected_intent: string | null; corrected_reply: string | null; note: string | null } }>(`/messages/${encodeURIComponent(messageId)}/feedback`, { method: 'POST', body }),
  promote: (messageId: string, body: { intent?: string | null; scope?: string | null }) =>
    api(`/messages/${encodeURIComponent(messageId)}/promote`, { method: 'POST', body: { ...body, kind: 'promoted' } }),
};
