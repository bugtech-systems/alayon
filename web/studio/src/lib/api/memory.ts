// The agent's typed memory (api/src/routes/memory.js). The shapes mirror
// api/src/memory/schemas.js: the API validates every write, the Studio validates
// the same fields before sending so mistakes show next to the field.
import { z } from 'zod';
import { api } from './client';

export const LANGUAGES = ['taglish', 'tagalog', 'english', 'any'] as const;
export const EXAMPLE_STAGES = ['respond', 'ask', 'confirm', 'handoff', 'fallback'] as const;
export const KNOWLEDGE_SOURCES = ['manual', 'policy', 'pos'] as const;

export type MemoryType = 'procedures' | 'knowledge' | 'examples' | 'phrasings';

const meta = {
  id: z.string(),
  is_active: z.boolean().optional(),
  needs_review: z.boolean().optional(),
  embedded: z.boolean().nullable().optional(),
  created_at: z.number().optional(),
  updated_at: z.number().optional(),
};

/** What a typed step does (Studio v2 §6.1); null is a prompt-only step. */
export const STEP_ACTIONS = ['ask', 'tool', 'confirm', 'branch', 'respond'] as const;
export type StepAction = (typeof STEP_ACTIONS)[number];

export const ProcedureStep = z.object({
  no: z.number().optional(),
  action: z.enum(STEP_ACTIONS).nullable().default(null),
  slot: z.string().nullable().default(null),
  when: z.string().nullable().default(null),
  goto: z.number().nullable().default(null),
  instruction: z.string(),
  tool: z.string().nullable(),
  args_map: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  requires: z.array(z.string()),
  on_success: z.number().nullable(),
  on_failure: z.number().nullable(),
  next_intent: z.string().nullable(),
});
export type ProcedureStep = z.infer<typeof ProcedureStep>;

export const Procedure = z.object({
  id: z.string(),
  intent: z.string(),
  version: z.number(),
  status: z.enum(['draft', 'active', 'retired']),
  goal: z.string(),
  preconditions: z.array(z.string()),
  steps: z.array(ProcedureStep),
  learned_as: z.string().nullable().optional(),
  created_by: z.string().nullable().optional(),
  created_at: z.number().optional(),
  updated_at: z.number().optional(),
});
export type Procedure = z.infer<typeof Procedure>;
export type ProcedureInput = Omit<Procedure, 'id' | 'version' | 'status' | 'created_by' | 'created_at' | 'updated_at' | 'learned_as'>;

export const Knowledge = z.object({
  ...meta,
  subject: z.string(),
  fact: z.string(),
  scope: z.string().nullable().optional(),
  intents: z.array(z.string()).default([]),
  source: z.string().default('manual'),
  valid_from: z.number().nullable().optional(),
  valid_until: z.number().nullable().optional(),
  verified_by: z.string().nullable().optional(),
});
export type Knowledge = z.infer<typeof Knowledge>;
export type KnowledgeInput = Pick<Knowledge, 'subject' | 'fact' | 'intents' | 'source'> & {
  scope: string; valid_from: number | null; valid_until: number | null; verified_by: string | null;
};

export const Example = z.object({
  ...meta,
  intent: z.string().nullable(),
  stage: z.string().default('respond'),
  language: z.string().nullable().default('taglish'),
  customer: z.string(),
  reply: z.string().nullable(),
  template: z.string().nullable().optional(),
  tone: z.array(z.string()).default([]),
  quality: z.number().default(1),
});
export type Example = z.infer<typeof Example>;
export type ExampleInput = {
  intent: string; stage: (typeof EXAMPLE_STAGES)[number]; language: (typeof LANGUAGES)[number];
  customer: string; reply: string; template: string | null; tone: string[]; quality: number;
};

export const Phrasing = z.object({
  ...meta,
  intent: z.string().nullable(),
  text: z.string(),
  language: z.string().nullable().default('taglish'),
  prev_intent: z.string().nullable().optional(),
});
export type Phrasing = z.infer<typeof Phrasing>;
export type PhrasingInput = { intent: string; text: string; language: (typeof LANGUAGES)[number]; prev_intent: string | null };

export type MemoryIssue = { path: string; message: string; tool?: string };

const list = <T extends z.ZodType>(row: T) => z.object({ ok: z.literal(true), total: z.number(), rows: z.array(row) });
const one = <T extends z.ZodType>(row: T) => z.object({ ok: z.literal(true), record: row });

export type ListFilter = { intent?: string; scope?: string; q?: string; needs_review?: boolean; active?: boolean };
const qs = (f: ListFilter = {}) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== '' && v !== null) p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

export const MemorySummary = z.object({
  ok: z.literal(true),
  types: z.array(z.object({ type: z.string(), total: z.number(), active: z.number(), needs_review: z.number(), not_embedded: z.number() })),
  procedures: z.record(z.string(), z.number()),
});

/** How often a record shaped a reply in the last 90 days, how those replies were rated, and its retrieval weight. */
export type MemoryUsage = { used: number; good: number; bad: number; weight: number; last_used_at: number | null };

export const memory = {
  summary: () => api('/memory/summary', {}, MemorySummary),
  usage: (ids: string[]) =>
    api<{ ok: true; usage: Record<string, MemoryUsage> }>(`/memory/usage?ids=${encodeURIComponent(ids.slice(0, 200).join(','))}`),

  procedures: (f: { intent?: string; status?: string } = {}) =>
    api(`/memory/procedures${qs(f)}`, {}, z.object({ ok: z.literal(true), rows: z.array(Procedure) })),
  createProcedure: (body: ProcedureInput) =>
    api('/memory/procedures', { method: 'POST', body }, z.object({ ok: z.literal(true), procedure: Procedure })),
  updateProcedure: (id: string, body: ProcedureInput) =>
    api(`/memory/procedures/${encodeURIComponent(id)}`, { method: 'PUT', body }, z.object({ ok: z.literal(true), procedure: Procedure })),
  activateProcedure: (id: string) =>
    api(`/memory/procedures/${encodeURIComponent(id)}/activate`, { method: 'POST', body: {} }, z.object({ ok: z.literal(true), procedure: Procedure })),
  deleteProcedure: (id: string) => api(`/memory/procedures/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  knowledge: (f?: ListFilter) => api(`/memory/knowledge${qs(f)}`, {}, list(Knowledge)),
  examples: (f?: ListFilter) => api(`/memory/examples${qs(f)}`, {}, list(Example)),
  phrasings: (f?: ListFilter) => api(`/memory/phrasings${qs(f)}`, {}, list(Phrasing)),

  saveKnowledge: (body: KnowledgeInput, id?: string) =>
    api(id ? `/memory/knowledge/${encodeURIComponent(id)}` : '/memory/knowledge', { method: id ? 'PUT' : 'POST', body }, one(Knowledge)),
  saveExample: (body: ExampleInput, id?: string) =>
    api(id ? `/memory/examples/${encodeURIComponent(id)}` : '/memory/examples', { method: id ? 'PUT' : 'POST', body }, one(Example)),
  savePhrasing: (body: PhrasingInput, id?: string) =>
    api(id ? `/memory/phrasings/${encodeURIComponent(id)}` : '/memory/phrasings', { method: id ? 'PUT' : 'POST', body }, one(Phrasing)),

  setActive: (type: Exclude<MemoryType, 'procedures'>, id: string, is_active: boolean) =>
    api(`/memory/${type}/${encodeURIComponent(id)}`, { method: 'PATCH', body: { is_active } }),
  remove: (type: Exclude<MemoryType, 'procedures'>, id: string) =>
    api(`/memory/${type}/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  exportAll: (type: MemoryType) => api<{ ok: true; type: string; records: unknown[] }>(`/memory/${type}/export`),
  importAll: (type: MemoryType, records: unknown[], partial = false) =>
    api<{ ok: boolean; created: number; invalid: Array<{ index: number; issues: MemoryIssue[] }> }>(
      `/memory/${type}/import`, { method: 'POST', body: { records, partial } }),
};

/* ── Catalog lookups shared by memory and intent editors ─────────────────── */

export const ToolSpec = z.object({
  name: z.string(),
  description: z.string().nullable().optional(),
  mutating: z.boolean().optional(),
  args: z.record(z.string(), z.unknown()).nullable().optional(),
  requires: z.array(z.string()).nullable().optional(),
});
export type ToolSpec = z.infer<typeof ToolSpec>;

export const catalog = {
  tools: () => api('/tools', {}, z.object({ ok: z.literal(true), tools: z.array(ToolSpec) })),
};

/* ── Live checks the editors run before saving (same rules as the API) ───── */

/** The POS tool that serves a live number in a fact, or null (api liveNumberIn). */
export function liveNumberIn(fact: string): { kind: string; tool: string; message: string } | null {
  const s = String(fact || '');
  if (/\b(?:balance|utang|balanse|outstanding|babayaran)\b/i.test(s) && /\d/.test(s)) {
    return { kind: 'balance', tool: 'customer_account', message: 'Balances change with every order and payment. The agent reads them with customer_account.' };
  }
  if (/(?:₱|\bphp\b|\bp(?=\s?\d))\s?\d|\d[\d,]*(?:\.\d{1,2})?\s*(?:pesos?|piso|php)\b/i.test(s)) {
    return { kind: 'price', tool: 'product_informations', message: 'Prices change in the POS catalog. The agent reads them with product_informations. State the policy without the amount.' };
  }
  if (/\b\d+\b[^.]{0,40}\b(?:in stock|natitira|remaining)\b/i.test(s) || /\bstock\b[^.]*\d/i.test(s)) {
    return { kind: 'stock', tool: 'inventory_levels', message: 'Stock counts change all day. The agent reads them with product_informations or inventory_levels.' };
  }
  return null;
}

export const PLACEHOLDER = /\{\{\s*(slots|tool|customer)\.([a-z0-9_.]+)\s*\}\}/gi;

/** Placeholders in a template, and any {{…}} that is not one of the three kinds. */
export function templateParts(template: string): { placeholders: string[]; unknown: string[] } {
  const placeholders: string[] = [];
  const unknown: string[] = [];
  for (const m of String(template || '').matchAll(/\{\{([^}]*)\}\}/g)) {
    if (/^\s*(slots|tool|customer)\.[a-z0-9_.]+\s*$/i.test(m[1])) placeholders.push(m[1].trim());
    else unknown.push(m[1]);
  }
  return { placeholders, unknown };
}

/** Fill a template with sample values for the live preview. */
export function previewTemplate(template: string, sample: Record<string, string>): string {
  return String(template || '').replace(/\{\{\s*((?:slots|tool|customer)\.[a-z0-9_.]+)\s*\}\}/gi, (_m, key: string) => sample[key] ?? `‹${key}›`);
}
