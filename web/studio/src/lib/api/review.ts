// Review: one inbox, sessions and Training proposals (api/src/routes/review.js).
import { api } from './client';
import type { IntentCheck } from './studio';
import type { Procedure, ProcedureInput } from './memory';

export type InboxSource = 'training' | 'unplaced' | 'held' | 'pick' | 'rating';
export type InboxStatus = 'open' | 'done' | 'approved' | 'rejected';

export type InboxItem = {
  id: string; kind: 'proposal' | 'held' | 'suggestion' | 'rating'; ref: { type: string; id: string };
  source: InboxSource; status: InboxStatus; raw_status: string;
  title: string; text: string | null; reply: string | null; intent: string | null; confidence: number | null; count: number;
  drafted?: boolean; proposal_kind?: 'new_intent' | 'improvement' | null; pick_kind?: string; rating?: 'up' | 'down' | 'correction'; note?: string | null;
  session_id: string | null; message_id: string | null; excluded: boolean; created_at: number; updated_at: number;
  done_by?: string | null; done_at?: number;
};
export type Inbox = { items: InboxItem[]; counts: { source: Record<InboxSource, number>; status: Record<InboxStatus, number> } };

export type RatedReply = { customer: string; reply: string; note?: string | null; source: string; intent?: string };

/** What a Training turn (or Propose) drafted: Studio v2 §5. */
export type TrainingProposal = {
  kind: 'new_intent' | 'improvement'; target_intent: string | null; name: string; description: string; goal: string;
  slots: Array<{ name: string; type?: string; required?: boolean; label?: string; prompt?: string }>;
  procedure: (ProcedureInput & Partial<Pick<Procedure, 'id'>>) | null;
  tools: Array<{ name: string; args_from: Record<string, string> }>;
  /** after: the Intent the conversation was in, suggested to lead to this one. */
  flow: { after?: string | null; next: string[]; complete_into: string | null; fallback: string | null; terminal: boolean };
  examples: Array<{ text: string; language: string }>;
  response_template: string | null;
  evidence: { session_id: string | null; message_ids: string[]; rated?: { good: RatedReply[]; bad: RatedReply[] } };
  /** Set when Free on a test Channel saved the draft as a draft Intent. */
  draft_intent_id?: string | null;
  confidence: number | null;
  change: { add_phrasings: string[]; add_slots: Array<{ name: string; type?: string; required?: boolean }>; score: number } | null;
  status: string;
};
export type IntentDraft = Record<string, unknown> & { name: string };
export type DraftResult = { draft: IntentDraft | null; checks: IntentCheck[]; model?: string | null; drafted_by?: 'model' | 'baseline' };
export type Drafted = { intent_draft: DraftResult; proposal: TrainingProposal | null };

export type SessionRow = { id: string; started_at: number; last_at: number; turns: number; excluded: number; first_message: string | null; channel: string | null };
export type Turn = { id: string; parent_id: string | null; direction: 'in' | 'out'; message: string; intent: string | null; created_at: number; channel: string | null; excluded: boolean; reason: string | null };
export type ExcludeResult = { ok: boolean; messages: number; memory: number; proposals: number; picks: number };

export const review = {
  inbox: (source: InboxSource | '' = '', status: InboxStatus | 'all' = 'open', signal?: AbortSignal) =>
    api<Inbox>(`/review/inbox?status=${status}${source ? `&source=${source}` : ''}`, { signal }),
  sessions: (signal?: AbortSignal, channel?: string) => api<{ rows: SessionRow[] }>(`/review/sessions?limit=60${channel ? `&channel=${channel}` : ''}`, { signal }),
  markDone: (ids: string[], done = true) => api<{ ok: true; changed: number }>('/review/items/done', { method: 'POST', body: { ids, done } }),
  turns: (id: string, signal?: AbortSignal) => api<{ turns: Turn[] }>(`/review/sessions/${encodeURIComponent(id)}/turns`, { signal }),
  excludeTurn: (messageId: string, excluded: boolean, reason?: string) =>
    api<ExcludeResult>(`/review/turns/${encodeURIComponent(messageId)}/exclude`, { method: 'POST', body: { excluded, reason } }),
  excludeSession: (id: string, excluded: boolean, reason?: string) =>
    api<ExcludeResult>(`/review/sessions/${encodeURIComponent(id)}/exclude`, { method: 'POST', body: { excluded, reason } }),
  propose: (messageIds: string[]) => api<Drafted & { id: string }>('/review/propose', { method: 'POST', body: { message_ids: messageIds } }),
  draft: (proposalId: string) => api<Drafted>(`/review/proposals/${encodeURIComponent(proposalId)}/draft`, { method: 'POST', body: {} }),
  learnedAs: (proposalId: string, form: Record<string, unknown>, procedure: unknown) =>
    api<{ text: string; model: string | null; drafted_by: 'model' | 'baseline' }>(`/review/proposals/${encodeURIComponent(proposalId)}/learned-as`, { method: 'POST', body: { form, procedure } }),
};
