// Review › Simulate: replay customer messages in each AI mode (api routes/simulate.js, evals/simulate.js).
import { api } from './client';
import type { AiMode } from './turns';

export type ReplayMessage = { text: string; expect_intent?: string | null };

export type SimTurn = {
  n: number; user: string; reply: string;
  intent: string | null; expect_intent: string | null; matched: boolean | null;
  stage: string | null; awaiting: string | null; confidence: number | null; ms: number;
  message_id: string | null; error: string | null;
  tools: Array<{ tool: string | null; ok: boolean; write?: boolean }>;
};
export type SimResult = {
  title: string; source_session_id: string | null; mode: AiMode;
  status: 'done' | 'stopped' | 'error'; reason: string | null; session_id?: string; turns: SimTurn[]; ms: number;
};
export type ModeSummary = { replays: number; turns: number; checked: number; matched: number; fallbacks: number; asked: number; errors: number; median_ms: number | null };
export type SimRun = {
  id: string; status: 'running' | 'passed' | 'failed' | 'error'; label: string | null; created_by: string | null;
  options: { modes: AiMode[]; replays: Array<{ title: string; source_session_id: string | null; messages: number }> };
  summary: { replays?: number; of?: number; by_mode?: Partial<Record<AiMode, ModeSummary>> };
  results?: SimResult[]; error: string | null; started_at: number; finished_at: number | null;
};

export type SessionRow = {
  id: string; contact_number: string | null; current_intent: string | null; turn_count: number | null;
  last_active_at: number | string | null; tags: string[] | null;
};

export const simulateApi = {
  start: (body: { session_id?: string; messages?: ReplayMessage[]; modes: AiMode[]; label?: string }) =>
    api<{ ok: true; run_id: string; runs: number }>('/review/simulate', { method: 'POST', body }),
  runs: () => api<{ ok: true; runs: SimRun[] }>('/review/simulations?limit=10'),
  run: (id: string) => api<{ ok: true; run: SimRun }>(`/review/simulations/${encodeURIComponent(id)}`),
  /** Recent conversations to replay (simulated ones left out). */
  sessions: async () => (await api<SessionRow[]>('/sessions?limit=40'))
    .filter((s) => !(s.tags || []).includes('simulation') && (s.turn_count ?? 0) > 0),
};

/** "message => intent" lines as replay messages; the intent part is optional. */
export function parseMessages(text: string): ReplayMessage[] {
  return text.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const [msg, intent] = line.split('=>').map((x) => x.trim());
    return { text: msg, expect_intent: intent || null };
  }).filter((m) => m.text);
}
