// Draft a custom tool from a plain request ("how many orders did this customer make this month"):
// the model writes a SQL query over the store's Alayon POS tables, or an API call when the request
// names a URL. The draft is checked with validateDefinition; a draft that fails the check is still
// returned with the reason, so the editor can show it and the owner can fix it.
import { draftModel } from '../learning/draftModel.js';
import { sqlCatalog, validateDefinition, ToolDefinitionError } from './custom.js';

const NAME = /^[a-z][a-z0-9_]{1,62}$/;
const TYPES = new Set(['string', 'number', 'boolean']);

const SYSTEM = `You write tools for a store's AI agent. Answer with one JSON object only:
{"kind":"sql"|"api","name":"lower_snake_case","description":"when the agent should use it and what it returns",
 "query":"for sql: one read-only SELECT","method":"GET"|"POST","url":"for api: https URL","result_path":"optional, e.g. data.items",
 "args":[{"name":"lower_snake_case","type":"string"|"number"|"boolean","required":true}],
 "sample_args":{"name":"a realistic test value"}}
Rules: put {{argument}} where a value goes, never literal customer data. {{customer_phone}} (as the POS stores it, e.g. "0917 555 0548"), {{customer_id}} (the customer's POS id) and {{customer_name}} are filled in automatically; do not list them in args.
SQL: PostgreSQL over the Alayon POS tables listed. Table and column names are case-sensitive CamelCase and must be double-quoted: SELECT "name", "priceCents" FROM "Product". Never write a schema (no public.). Money columns end in Cents and hold centavos: show pesos as ("totalCents" / 100.0). Every table already holds only this store's rows; do not filter by store. Dates: now() - interval '30 days'; every selected column not in an aggregate goes in GROUP BY. One SELECT or WITH…SELECT, no semicolons, no comments, add ORDER BY and LIMIT 50 when it returns many rows.
API: only when the request gives the URL or service; GET reads, POST changes data.`;

/** Turn a model answer into an editor draft: { kind, name, description, config, sample_args }. */
export function draftFromAnswer(raw, { kind: wanted = null } = {}) {
  const a = raw && typeof raw === 'object' ? raw : {};
  const kind = wanted || (a.kind === 'api' || (!a.query && a.url) ? 'api' : 'sql');
  const name = String(a.name || '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').replace(/^custom_/, '').slice(0, 62);
  const builtins = new Set(['customer_phone', 'customer_id', 'customer_name']);
  const args = (Array.isArray(a.args) ? a.args : [])
    .map((x) => ({ name: String(x?.name || '').toLowerCase(), type: TYPES.has(x?.type) ? x.type : 'string', required: x?.required !== false }))
    .filter((x) => NAME.test(x.name) && !builtins.has(x.name));
  const config = {
    args: Object.fromEntries(args.map((x) => [x.name, x.type])),
    required: args.filter((x) => x.required).map((x) => x.name),
    ...(kind === 'sql'
      ? { query: String(a.query || '').trim().replace(/;\s*$/, '') }
      : { method: String(a.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET', url: String(a.url || '').trim(), result_path: a.result_path ? String(a.result_path) : null }),
  };
  const sample = a.sample_args && typeof a.sample_args === 'object' ? a.sample_args : {};
  return {
    kind,
    name: NAME.test(name) ? name : 'new_tool',
    description: String(a.description || '').trim().slice(0, 500),
    config,
    sample_args: Object.fromEntries(args.map((x) => [x.name, sample[x.name] == null ? '' : String(sample[x.name])])),
  };
}

/** Ask the model for a tool and check it. Returns { draft, error, model }. */
export async function generateTool(request, { kind = null, llm = draftModel } = {}) {
  const tables = kind === 'api' ? [] : await sqlCatalog().catch(() => []);
  const prompt = [
    `Request: ${String(request).trim()}`,
    kind ? `Kind: ${kind}` : null,
    tables.length ? `Alayon POS tables (this store's rows only):\n${tables.map((t) => `- "${t.table}"(${t.columns.map((c) => `"${c}"`).join(', ')})${t.note ? ` -- ${t.note}` : ''}`).join('\n')}` : null,
  ].filter(Boolean).join('\n\n');
  const out = await llm({ system: SYSTEM, prompt });
  let parsed = null;
  try { parsed = JSON.parse(String(out.text || '').replace(/^```(?:json)?|```$/g, '').trim()); } catch { /* handled below */ }
  if (!parsed) return { draft: null, error: 'The model did not return a tool. Try describing it in other words.', model: out.model ?? null };
  const draft = draftFromAnswer(parsed, { kind });
  let error = null;
  try {
    const def = validateDefinition(draft.kind, draft.config);
    draft.config = { ...draft.config, ...(draft.kind === 'sql' ? { query: def.query } : {}), mutating: def.mutating };
  } catch (e) {
    if (!(e instanceof ToolDefinitionError)) throw e;
    error = e.message;
  }
  if (!draft.description) error ||= 'Add a description so the agent knows when to use it.';
  return { draft, error, model: out.model ?? null };
}
