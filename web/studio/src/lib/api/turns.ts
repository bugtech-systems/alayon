// Chat view and Playground calls, with the response shapes the Studio reads.
// Turn responses are large and evolve with the agent, so only the fields the
// UI relies on are typed; the rest stays available as unknown for the Logs tab.
import { z } from 'zod';
import { api, apiStream, ApiError } from './client';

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
  /** The same turn, reporting each stage and tool call as it happens. */
  turnLive: async (body: { message: string; session_id?: string | null; contact_number?: string | null },
    onProgress: (p: TurnProgress) => void, signal?: AbortSignal) => {
    let result: unknown = null;
    let failure: string | null = null;
    await apiStream('/chat-view/turn?stream=1', body, (line) => {
      if (line.type === 'progress') onProgress(line as unknown as TurnProgress);
      else if (line.type === 'result') result = line;
      else if (line.type === 'error') failure = String(line.error || 'The agent could not answer');
    }, signal);
    if (!result) throw new ApiError(502, failure || 'The agent did not finish the turn');
    return ChatTurnResponse.parse(result);
  },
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
    /** The intents the turn nearly picked (api langchain/candidates.js). */
    candidates?: Candidate[] | null; forced?: boolean; ambiguous?: boolean | null;
  };
  retrieval?: { promoted?: number; knowledge?: number; examples?: number; top_promoted_score?: number | null; top_hint?: string | null };
  models?: { classify?: string | null; extract?: string | null; agent?: string | null; compose?: string | null; compose_primary?: string | null };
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
  /** The pipeline stages that ran, each with its time and a short outcome (api langchain/pipeline). */
  pipeline?: PipelineRun[] | null;
  /** What the turn did and found, after the guard's source check (api langchain/responsePlan.js). */
  plan?: ResponsePlanRecord | null;
};

/**
 * One Turn as Studio shows it (api GET /analytics/loop/turns/:id/view, src/turns/turnRecord.js turnView).
 * `counted` is false for a test Channel's Turn or a reply a rerun replaced.
 */
export type StoredTurnView = {
  id: string;
  session_id: string;
  created_at: number;
  channel: string | null;
  counted: boolean;
  superseded_by: string | null;
  answer_mode: string | null;
  user_text: string | null;
  reply: string | null;
  intent: string | null;
  confidence: number | null;
  routed_by: string | null;
  outcome: 'answered' | 'asked' | 'fallback';
  awaiting: string | null;
  stages: Array<{ stage: string; ms: number | null; label: string }>;
  tools: Array<{ tool: string; ok: boolean; write: boolean; error: string | null; ms: number | null }>;
  guards: string[];
  total_ms: number | null;
  rating: 'good' | 'bad' | 'correction' | null;
  trace_id: string | null;
};

export type PipelineStageName = 'context' | 'understand' | 'plan' | 'clarify' | 'process' | 'respond' | 'guard' | 'next';
export type PipelineRun = { stage: PipelineStageName | string; ms: number | null; outcome: Record<string, unknown> | null };
export type PlanFact = { label: string; value: string; source?: string };
export type ResponsePlanRecord = {
  did: string[];
  found: PlanFact[];
  needs: string[] | null;
  confirm: { action: string; summary: Record<string, string> } | null;
  next: string[] | null;
  dropped: Array<PlanFact & { reason: string }>;
  templated: boolean;
};

/** One intent the agent considered for a turn, scored 0..1, with where the score came from. */
export type Candidate = { intent: string; score: number; sources: Array<'classifier' | 'retrieval' | 'transition'>; picked: boolean };

/** Another way to write a reply (Playground "Show alternatives"). The first is always the original. */
export type Alternative = { id: string; style: string; label: string; text: string; ms: number | null; flags: string[]; unverified?: string[] };

/** A trainer's pick waiting in Review (api learning/suggestions.js). */
export type SuggestionKind = 'intent_example' | 'preferred_reply' | 'reply_correction';
export type Suggestion = {
  id: string; kind: SuggestionKind; status: 'pending' | 'approved' | 'rejected';
  message_id: string | null; session_id: string | null; utterance: string; intent: string | null; from_intent: string | null;
  prev_intent: string | null; dialect: string | null; response_text: string | null; original_reply: string | null;
  rejected_texts: string[]; note: string | null; created_by: string | null; reviewer: string | null; review_note: string | null;
  result: SuggestionLearned | null; created_at: number; updated_at: number;
};
/** What approving a suggestion changed. */
export type SuggestionLearned = {
  created: Array<{ id: string; store: string; label: string }>;
  quality: Array<{ id: string; store: string | null; label: string; quality_before: number; quality_after: number }>;
  rated_original: 'up' | 'down' | null;
  weights: LearnedItem[];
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
  rag_promoted_id?: string | null;
  meta?: {
    loop?: LoopRecord; customer_snapshot?: Record<string, unknown> | null; feedback?: string; prediction?: { intent?: string | null; source?: string };
    alternatives?: Alternative[]; picked_alternative?: string; rerun_of?: string; rerun_from_intent?: string | null;
    [k: string]: unknown;
  } | null;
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
  candidates?: Candidate[];
  /** Set on a re-run: the reply it replaced. */
  replaced?: { inbound_id: string; outbound_id: string; reply: string; intent: string | null };
  suggestion_id?: string | null;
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

/** A slot as the intent's slot_schema declares it (api langchain/slotTools.js). */
export type SlotDef = {
  name: string; type?: string; label?: string; required?: boolean; prompt?: string; example?: string;
  regex?: string; values?: string[]; options?: string[]; min?: number; max?: number;
};
export type IntentOption = {
  id: string; name: string; scope: string; description?: string | null;
  slot_schema?: Array<SlotDef | string> | string | null; confidence_threshold?: number | string | null;
};

export type ModelOption = { id: string; name: string; model_name: string; role: string; is_active: boolean };

/** The session context a turn reads (api src/langchain/turnContext.js, Studio v2 §4.1). */
export type SlotSource = 'customer' | 'system' | 'agent' | 'unknown';
export type TurnContext = {
  v: number;
  session: { id: string | null; turn: number; mode: string | null; channel: string | null };
  customer: { id: string | null; name: string | null } | null;
  message: { text: string; language: string | null };
  history: { recent: Array<{ role: string; text: string; intent: string | null }> };
  slots: {
    values: Array<{ name: string; value: unknown; source: SlotSource; turn: number | null; intent: string | null; at?: number }>;
    log: Array<{ turn: number; slot: string; op: 'set' | 'changed' | 'cleared'; from: unknown; to: unknown; intent: string | null }>;
  };
  intents: {
    current: { name: string; required: Array<{ name: string; type: string; required: boolean; label: string | null }>; filled: string[]; missing: string[] } | null;
    recent: Array<{ turn: number; intent: string; extracted: Record<string, unknown>; missing: string[]; outcome: string | null; at: number }>;
  };
  tool_results: Array<{ turn: number; tool: string; args: Record<string, unknown>; ok: boolean; write: boolean; error: string | null; summary: string; data: unknown; at: number; fresh_until: number | null; stale: boolean }>;
  awaiting: { kind: string; detail: unknown } | null;
};
export type ContextSource = 'redis' | 'memory' | 'postgres' | 'empty';

/** One live step of a turn while it runs: a pipeline stage or a tool call. */
export type TurnProgress =
  | { kind: 'stage'; stage: string; phase: 'start' | 'done'; ms?: number; at: number; outcome?: unknown }
  | { kind: 'tool'; tool: string; phase: 'start' | 'done'; write: boolean; ok?: boolean; ms?: number; at: number };

export const playground = {
  turn: (body: { message: string; session_id?: string | null; contact_number?: string | null; overrides?: Overrides }, signal?: AbortSignal) =>
    api<PlaygroundTurn>('/playground/turn', { method: 'POST', body: { ...body, return_trace: true }, signal }),
  /** The same turn, reporting each stage and tool call as it happens. */
  turnLive: async (body: { message: string; session_id?: string | null; contact_number?: string | null; overrides?: Overrides },
    onProgress: (p: TurnProgress) => void, signal?: AbortSignal): Promise<PlaygroundTurn> => {
    let result: PlaygroundTurn | null = null;
    let failure: string | null = null;
    await apiStream('/playground/turn', { ...body, return_trace: true, stream: true }, (line) => {
      if (line.type === 'progress') onProgress(line as unknown as TurnProgress);
      else if (line.type === 'result') result = line as unknown as PlaygroundTurn;
      else if (line.type === 'error') failure = String(line.error || 'The agent could not answer');
    }, signal);
    if (!result) throw new ApiError(500, failure || 'The agent did not finish the turn');
    return result;
  },
  customers: (q: string) =>
    api<{ customers: PosCustomer[]; source?: string }>(`/playground/customers?limit=50${q ? `&q=${encodeURIComponent(q)}` : ''}`),
  intents: () => api<{ intents: IntentOption[] }>('/playground/intents'),
  models: () => api<{ models: ModelOption[] }>('/playground/models'),
  context: (sessionId: string) =>
    api<{ session: SessionRow; messages: ApiMessage[] }>(`/playground/session/${encodeURIComponent(sessionId)}/context`),
  patchSession: (sessionId: string, patch: Partial<Pick<SessionRow, 'current_intent' | 'current_scope' | 'awaiting' | 'slots' | 'pending_action'>>) =>
    api<{ session: SessionRow }>(`/playground/session/${encodeURIComponent(sessionId)}`, { method: 'PATCH', body: patch }),
  /** The context the session's next turn starts from. */
  sessionContext: (sessionId: string) =>
    api<{ ok: true; source: ContextSource; context: TurnContext }>(`/sessions/${encodeURIComponent(sessionId)}/context`),
  reset: (sessionId: string) => api(`/sessions/${encodeURIComponent(sessionId)}/reset`, { method: 'POST', body: {} }),
  feedback: (messageId: string, body: { feedback: 'up' | 'down' | 'correction'; corrected_intent?: string | null; corrected_reply?: string | null; note?: string | null }) =>
    api<{ ok: true; id: string; proposal_id: string | null; suggestion_ids?: string[]; learned?: LearnedItem[]; annotation: { corrected_intent: string | null; corrected_reply: string | null; note: string | null } }>(`/messages/${encodeURIComponent(messageId)}/feedback`, { method: 'POST', body }),
  /** Re-run the latest turn with the chosen intent; the pick is queued in Review unless learn is false. */
  rerun: (messageId: string, body: { intent: string; learn?: boolean; overrides?: Overrides }, signal?: AbortSignal) =>
    api<PlaygroundTurn>(`/playground/turns/${encodeURIComponent(messageId)}/rerun`, { method: 'POST', body, signal }),
  alternatives: (messageId: string, count = 2, signal?: AbortSignal) =>
    api<{ ok: true; message_id: string; alternatives: Alternative[] }>(`/playground/turns/${encodeURIComponent(messageId)}/alternatives`, { method: 'POST', body: { count }, signal }),
  pick: (messageId: string, alternativeId: string) =>
    api<{ ok: true; suggestion: Suggestion }>(`/playground/turns/${encodeURIComponent(messageId)}/pick`, { method: 'POST', body: { alternative_id: alternativeId } }),
  sessionSuggestions: (sessionId: string) =>
    api<{ by_message: Record<string, Array<Pick<Suggestion, 'id' | 'kind' | 'status' | 'message_id' | 'intent' | 'response_text'>>> }>(`/playground/session/${encodeURIComponent(sessionId)}/suggestions`),
  promote: (messageId: string, body: { intent?: string | null; scope?: string | null }) =>
    api(`/messages/${encodeURIComponent(messageId)}/promote`, { method: 'POST', body: { ...body, kind: 'promoted' } }),
};

/* ── Review: training suggestions ─────────────────────────────────────── */
export const suggestions = {
  list: (status: 'pending' | 'approved' | 'rejected' | 'all' = 'pending', kind?: SuggestionKind) =>
    api<{ rows: Suggestion[]; pending: number }>(`/learning/suggestions?status=${status}${kind ? `&kind=${kind}` : ''}`),
  approve: (id: string, body: { note?: string | null; intent?: string; response_text?: string } = {}) =>
    api<{ ok: true; suggestion: Suggestion; learned: SuggestionLearned }>(`/learning/suggestions/${encodeURIComponent(id)}/approve`, { method: 'POST', body }),
  reject: (id: string, note?: string | null) =>
    api<{ ok: true; suggestion: Suggestion }>(`/learning/suggestions/${encodeURIComponent(id)}/reject`, { method: 'POST', body: { note: note ?? null } }),
  bulk: (ids: string[], action: 'approve' | 'reject') =>
    api<{ ok: true; results: Array<{ id: string; ok: boolean; error?: string; learned?: SuggestionLearned }> }>('/learning/suggestions/bulk', { method: 'POST', body: { ids, action } }),
};
