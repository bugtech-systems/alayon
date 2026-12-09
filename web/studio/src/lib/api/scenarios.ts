// Store scenarios, personas and goal simulations (api routes/scenarios.js, evals/simulate.js).
import { api } from './client';
import type { AiMode } from './turns';

export type ScenarioGoal = {
  reach_intent?: string | null;
  reach_awaiting?: 'confirmation' | null;
  with_slots?: Record<string, string | number>;
  tool?: string | null;
  reply_includes?: string[];
  max_turns?: number;
};
export type ScenarioTurn = string | { user: string; expect?: Record<string, unknown>; soft?: Record<string, unknown> };
export type StoreScenario = {
  id: string; title: string; category: string; description: string | null; persona_id: string | null;
  turns: ScenarioTurn[]; goal: ScenarioGoal; modes: AiMode[]; template_id: string | null;
  created_by: string | null; created_at: number; updated_at: number;
};
export type ScenarioInput = Pick<StoreScenario, 'title' | 'turns' | 'goal'> & { description?: string | null; persona_id?: string | null; modes?: AiMode[]; category?: string };
export type Persona = { id: string; label: string; contact_number: string | null; answers: Record<string, string | number>; note: string | null; created_at: number; updated_at: number };
export type PersonaInput = { label: string; contact_number?: string | null; answers: Record<string, string | number>; note?: string | null };
export type Template = { id: string; title: string; category: string; description: string | null; turns: string[]; writes: boolean };

export type SimTurn = {
  n: number; by: 'script' | 'persona'; user: string; reply: string; intent: string | null; stage: string | null; awaiting: string | null;
  confidence: number | null; ms: number; requested: string[]; message_id: string | null; error: string | null;
  tools: Array<{ tool: string | null; ok: boolean; write?: boolean }>;
};
export type SimResult = {
  scenario_id: string | null; title: string; goal: ScenarioGoal; persona: string | null; mode: AiMode;
  status: 'reached' | 'missed' | 'error'; reason: string | null; session_id?: string; turns: SimTurn[];
  path: Array<string | null>; clarifications: number; fallbacks: number; ms: number;
  goal_check?: { reached: boolean; why: string | null; slots: Array<{ slot: string; want: unknown; got: unknown; ok: boolean }> } | null;
};
export type SimRun = {
  id: string; status: 'running' | 'passed' | 'failed' | 'error'; label: string | null; created_by: string | null;
  options: { modes: AiMode[]; scenarios: Array<{ id: string | null; title: string }> };
  summary: { runs?: number; reached?: number; of?: number };
  results?: SimResult[]; error: string | null; started_at: number; finished_at: number | null;
};

export const scenariosApi = {
  list: () => api<{ scenarios: StoreScenario[] }>('/scenarios/custom'),
  create: (body: ScenarioInput) => api<{ scenario: StoreScenario }>('/scenarios/custom', { method: 'POST', body }),
  update: (id: string, body: Partial<ScenarioInput>) => api<{ scenario: StoreScenario }>(`/scenarios/custom/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
  remove: (id: string) => api(`/scenarios/custom/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  templates: () => api<{ scenarios: Template[] }>('/scenarios'),
  copyTemplate: (id: string) => api<{ scenario: StoreScenario }>(`/scenarios/templates/${encodeURIComponent(id)}/copy`, { method: 'POST', body: {} }),
  personas: () => api<{ personas: Persona[] }>('/scenarios/personas'),
  createPersona: (body: PersonaInput) => api<{ persona: Persona }>('/scenarios/personas', { method: 'POST', body }),
  updatePersona: (id: string, body: Partial<PersonaInput>) => api<{ persona: Persona }>(`/scenarios/personas/${encodeURIComponent(id)}`, { method: 'PATCH', body }),
  removePersona: (id: string) => api(`/scenarios/personas/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  simulate: (body: { scenario_ids: string[]; modes?: AiMode[]; label?: string }) =>
    api<{ run_id: string; runs: number }>('/scenarios/simulate', { method: 'POST', body }),
  runs: () => api<{ runs: SimRun[] }>('/scenarios/simulations?limit=10'),
  run: (id: string) => api<{ run: SimRun }>(`/scenarios/simulations/${encodeURIComponent(id)}`),
};

export const turnText = (t: ScenarioTurn) => (typeof t === 'string' ? t : t.user);
export function describeGoal(g: ScenarioGoal): string {
  const parts: string[] = [];
  if (g.reach_awaiting === 'confirmation') parts.push(`asks to confirm${g.reach_intent ? ` ${g.reach_intent.replaceAll('_', ' ')}` : ''}`);
  else if (g.reach_intent) parts.push(`reaches ${g.reach_intent.replaceAll('_', ' ')}`);
  const slots = Object.entries(g.with_slots ?? {});
  if (slots.length) parts.push(`with ${slots.map(([k, v]) => `${k.replaceAll('_', ' ')} ${v}`).join(', ')}`);
  if (g.tool) parts.push(`using ${g.tool}`);
  if (g.reply_includes?.length) parts.push(`reply mentions ${g.reply_includes.join(', ')}`);
  return parts.join(' ') || 'No goal';
}
