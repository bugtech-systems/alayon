'use client';
// Custom tools: calls the owner writes for the agent.
//   API call:  GET or POST to a URL with {{argument}} placeholders, an optional secret header.
//   SQL query: one read-only SELECT over this store's Alayon POS tables (its own rows only);
//              {{argument}} values are bound safely.
//   Connector: bound to one the server admin configured (CUSTOM_TOOL_CONNECTORS), when there are any.
// Generate drafts the whole tool from a plain request (the model writes the SQL or API call and
// sample values); the form is filled in to check, test and save.
// Test runs the draft once with sample values. A saved tool joins the tool list; an intent
// must list it (Intents › Tools) before the agent calls it.
// Every tool is saved as one definition (api/src/tools/definition.js). The form covers one call;
// Definition edits the whole of it: several steps, the POS connection, saves, cache, staff only, MCP.
import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Braces, Database, Globe, Play, Plug, Plus, Sparkles, Trash2, X } from 'lucide-react';
import { api } from '@/lib/api/client';
import { intentsApi, toolsApi, type ToolDefinition } from '@/lib/api/studio';
import { ApiError } from '@/lib/api/client';
import { ToolDefinitionEditor } from '@/components/models/ToolDefinitionEditor';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card, CardBody, CardTitle } from '@/components/ui/Card';
import { Field } from '@/components/ui/Field';
import { Input, Textarea } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { FormStatus, Loading } from '@/components/ui/State';
import { cn } from '@/lib/cn';

type Kind = 'api' | 'sql' | 'connector';
type ArgType = 'string' | 'number' | 'boolean';
type ToolConfig = {
  method?: 'GET' | 'POST'; url?: string; query?: string; result_path?: string | null; secret_header?: string;
  mutating?: boolean; args?: Record<string, ArgType>; required?: string[];
};
type Tool = {
  name: string; kind: Kind | 'mcp'; connector: string | null; description: string; config: ToolConfig; has_secret: boolean;
  /** The saved tool as its definition, or why it does not load. */
  definition: ToolDefinition | null; problem: string | null;
};
type Step = { method?: string; path?: string; result?: string; use?: string };
type Connector = { id: string; type: 'api' | 'mcp' | 'sql'; mutating: boolean; args: Record<string, string> };
type Catalog = { tools: Tool[]; connectors: Connector[]; sql_tables: { table: string; columns: string[]; note?: string }[] };
type Arg = { name: string; type: ArgType; required: boolean };
type TestResult = { ok: boolean; message: string; data: unknown; error?: string; ms: number };
type Generated = {
  ok: true; error: string | null; model: string | null;
  draft: { kind: 'api' | 'sql'; name: string; description: string; config: ToolConfig; sample_args: Record<string, string> };
};

const PREFIX = 'custom.';
const KINDS: { key: Kind; label: string; icon: typeof Globe; help: string }[] = [
  { key: 'api', label: 'API call', icon: Globe, help: 'Call a web service: loyalty points, delivery tracking, a booking system.' },
  { key: 'sql', label: 'SQL query', icon: Database, help: "Read this store's Alayon POS data with one SELECT: sales, customers, products, jobs, staff." },
  { key: 'connector', label: 'Connector', icon: Plug, help: 'Use a connection the server admin set up.' },
];
const BUILTINS = ['customer_phone', 'customer_id', 'customer_name'];
const EXAMPLE_SQL = 'SELECT "receiptNo", "totalCents" / 100.0 AS total_php, "createdAt"\n  FROM "Sale"\n WHERE "customerId" = {{customer_id}}\n ORDER BY "createdAt" DESC\n LIMIT 10';

type Draft = {
  kind: Kind; name: string; description: string; connector: string;
  method: 'GET' | 'POST'; url: string; query: string; resultPath: string; secretHeader: string; secret: string; clearSecret: boolean;
  mutating: boolean; args: Arg[];
};

/** A saved definition in the form's terms, when the form can show it (one call, or a query). */
function legacyConfig(def: ToolDefinition | null): ToolConfig | null {
  if (!def) return null;
  const args = Object.fromEntries(Object.entries(def.inputs.properties).map(([k, p]) => [k, p.type])) as Record<string, ArgType>;
  if (def.kind === 'sql') return { query: String(def.config.query ?? ''), args, required: def.inputs.required };
  const steps = (def.config.steps as Step[] | undefined) ?? [];
  if (def.kind !== 'api' || def.config.connection !== 'http' || steps.length !== 1 || def.config.output || !['GET', 'POST'].includes(String(steps[0].method))) return null;
  return {
    method: steps[0].method as 'GET' | 'POST', url: `${String(def.config.base_url ?? '')}${steps[0].path ?? ''}`, result_path: steps[0].result ?? null,
    secret_header: String(def.config.secret_header ?? 'authorization'), mutating: def.effect === 'write', args, required: def.inputs.required,
  };
}
/** True when the form can edit the tool; otherwise it opens as a definition. */
const formFits = (tool: Tool) => tool.kind === 'connector' || !tool.definition || Boolean(legacyConfig(tool.definition));

function draftOf(tool?: Tool, kind: Kind = 'api'): Draft {
  const c = (tool && legacyConfig(tool.definition)) ?? tool?.config ?? {};
  const required = c.required ?? Object.keys(c.args ?? {});
  return {
    kind: (tool?.kind === 'mcp' ? 'api' : tool?.kind) ?? kind, name: tool ? tool.name.slice(PREFIX.length) : '', description: tool?.description ?? '', connector: tool?.connector ?? '',
    method: c.method ?? 'GET', url: c.url ?? '', query: c.query ?? '', resultPath: c.result_path ?? '', secretHeader: c.secret_header ?? 'authorization',
    secret: '', clearSecret: false, mutating: c.mutating ?? false,
    args: Object.entries(c.args ?? {}).map(([name, type]) => ({ name, type, required: required.includes(name) })),
  };
}

function configOf(d: Draft): ToolConfig {
  const args = Object.fromEntries(d.args.filter((a) => a.name).map((a) => [a.name, a.type]));
  const required = d.args.filter((a) => a.name && a.required).map((a) => a.name);
  return d.kind === 'sql'
    ? { query: d.query, args, required }
    : { method: d.method, url: d.url, result_path: d.resultPath || null, secret_header: d.secretHeader, mutating: d.mutating, args, required };
}

const placeholders = (text: string) => [...new Set([...text.matchAll(/\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/g)].map((m) => m[1]))];

export function CustomTools() {
  const client = useQueryClient();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState<string | null>(null); // saved tool name, '' for a new one
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const query = useQuery({ queryKey: ['custom-tools'], queryFn: ({ signal }) => api<Catalog>('/custom-tools', { signal }) });
  const intents = useQuery({ queryKey: ['intent-catalog'], queryFn: ({ signal }) => intentsApi.list(signal) });
  const usedBy = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const i of intents.data?.data ?? []) {
      for (const n of new Set([i.tool_name, ...((i.metadata?.tool_names as string[] | undefined) ?? [])].filter(Boolean) as string[])) {
        map.set(n, [...(map.get(n) ?? []), i.name]);
      }
    }
    return map;
  }, [intents.data]);
  const refresh = () => Promise.all(['custom-tools', 'tool-specs', 'tools'].map((k) => client.invalidateQueries({ queryKey: [k] })));
  const save = useMutation({
    mutationFn: (d: Draft) => api(`/custom-tools/${encodeURIComponent(PREFIX + d.name.trim())}`, {
      method: 'PUT',
      body: {
        kind: d.kind, description: d.description.trim(),
        ...(d.kind === 'connector' ? { connector: d.connector } : { config: configOf(d) }),
        ...(d.kind === 'api' && (d.secret || d.clearSecret) ? { secret: d.clearSecret ? null : d.secret } : {}),
      },
    }),
    onSuccess: async () => { await refresh(); setDraft(null); setEditing(null); },
  });
  const [defEditing, setDefEditing] = useState<Tool | null>(null);
  const saveDef = useMutation({
    mutationFn: (def: Record<string, unknown>) => toolsApi.saveCustom(def as ToolDefinition),
    onSuccess: async () => { await refresh(); setDefEditing(null); },
  });
  const remove = useMutation({
    mutationFn: (tool: string) => api(`/custom-tools/${encodeURIComponent(tool)}`, { method: 'DELETE' }),
    onSuccess: async () => { setConfirmDelete(null); await refresh(); },
  });

  const connectors = query.data?.connectors ?? [];
  const tools = query.data?.tools ?? [];
  const open = (tool?: Tool, kind?: Kind) => { setEditing(tool?.name ?? ''); setDraft(draftOf(tool, kind)); save.reset(); };

  return (
    <Card>
      <CardTitle title="Custom tools" sub="Your own API calls and SQL queries for the agent. Add a saved tool to an intent so the agent can use it."
        actions={draft === null ? <Button size="sm" onClick={() => open()}><Plus size={14} /> New tool</Button> : undefined} />
      <CardBody className="space-y-4">
        {query.isLoading ? <Loading rows={2} /> : <>
          {query.isError && <p className="text-xs text-muted">The tool list did not load. Saved tools still work; reload to edit them.</p>}
          {!query.isError && tools.length === 0 && draft === null && (
            <p className="text-sm text-muted">No custom tools yet. Create one to look up loyalty points, check a delivery service, or read past orders.</p>
          )}
          {tools.length > 0 && (
            <ul className="divide-y divide-border rounded-lg border border-border">
              {tools.map((tool) => {
                const kind = KINDS.find((k) => k.key === tool.kind) ?? (tool.kind === 'mcp' ? { ...KINDS[2], label: 'MCP tool' } : KINDS[2]);
                const c = tool.kind === 'connector' ? connectors.find(({ id }) => id === tool.connector) : null;
                const writes = tool.definition ? tool.definition.effect === 'write' : (tool.kind === 'api' ? tool.config.mutating : c?.mutating);
                const steps = ((tool.definition?.config.steps as Step[] | undefined) ?? []);
                const used = usedBy.get(tool.name) ?? [];
                return (
                  <li key={tool.name} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                    <kind.icon size={15} className="text-muted shrink-0" aria-hidden />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-sm">{tool.name}</span>
                        <Badge tone="blue">{kind.label}{tool.kind === 'api' ? (steps.length > 1 ? ` · ${steps.length} steps` : ` · ${steps[0]?.method ?? tool.config.method ?? 'GET'}`) : ''}</Badge>
                        {tool.definition?.config.connection === 'pos' && <Badge tone="brand">Alayon POS</Badge>}
                        {tool.definition?.audience === 'staff' && <Badge tone="blue">staff only</Badge>}
                        {tool.problem && <Badge tone="red" title={tool.problem}>does not load</Badge>}
                        {tool.kind === 'connector' && !c && <Badge tone="yellow">connector missing</Badge>}
                        {writes && <Badge tone="yellow">asks to confirm</Badge>}
                        {tool.has_secret && <Badge>secret set</Badge>}
                        {used.length ? used.map((n) => <Badge key={n} tone="brand" className="font-mono">{n}</Badge>)
                          : <Link href="/intents" className="text-[11px] text-brand-300 hover:underline">Not used by an intent yet</Link>}
                      </div>
                      <p className="text-xs text-muted mt-0.5">{tool.description}</p>
                    </div>
                    {confirmDelete === tool.name ? <>
                      <Button size="sm" variant="danger" disabled={remove.isPending} onClick={() => remove.mutate(tool.name)}>{remove.isPending ? 'Deleting…' : 'Delete'}</Button>
                      <Button size="sm" variant="secondary" onClick={() => setConfirmDelete(null)}>Keep</Button>
                    </> : <>
                      {formFits(tool) && <Button size="sm" variant="secondary" disabled={draft !== null} onClick={() => open(tool)}>Edit</Button>}
                      {tool.definition && <Button size="sm" variant="ghost" title="Edit the whole definition: steps, saves, cache, staff only"
                        onClick={() => { saveDef.reset(); setDefEditing(defEditing?.name === tool.name ? null : tool); }}><Braces size={13} aria-hidden /> Definition</Button>}
                      <Button size="sm" variant="ghost" aria-label={`Delete ${tool.name}`} onClick={() => { remove.reset(); setConfirmDelete(tool.name); }}><Trash2 size={14} /></Button>
                    </>}
                  </li>
                );
              })}
            </ul>
          )}
          <FormStatus error={remove.error} />
          {defEditing?.definition && (
            <ToolDefinitionEditor definition={defEditing.definition} title={`Definition of ${defEditing.name}`} saving={saveDef.isPending}
              error={saveDef.error ? (saveDef.error instanceof ApiError ? saveDef.error.message : 'Could not save') : null}
              onCancel={() => setDefEditing(null)} onSave={(def) => saveDef.mutate(def)} />
          )}
          {draft && (
            <ToolEditor draft={draft} setDraft={setDraft} isNew={editing === ''} saved={tools.find((t) => t.name === editing)}
              connectors={connectors} tables={query.data?.sql_tables ?? []}
              saving={save.isPending} error={save.error}
              onSave={() => save.mutate(draft)} onCancel={() => { setDraft(null); setEditing(null); }} />
          )}
        </>}
      </CardBody>
    </Card>
  );
}

function ToolEditor({ draft: d, setDraft, isNew, saved, connectors, tables, saving, error, onSave, onCancel }: {
  draft: Draft; setDraft: (d: Draft) => void; isNew: boolean; saved?: Tool; connectors: Connector[];
  tables: Catalog['sql_tables']; saving: boolean; error: unknown; onSave: () => void; onCancel: () => void;
}) {
  const set = (patch: Partial<Draft>) => setDraft({ ...d, ...patch });
  const kinds = KINDS.filter((k) => k.key !== 'connector' || connectors.length > 0 || d.kind === 'connector');
  const selected = connectors.find(({ id }) => id === d.connector);
  const source = d.kind === 'sql' ? d.query : d.url;
  // Placeholders used in the URL or query that are not arguments yet: offer to add them.
  const unknown = placeholders(source).filter((p) => !BUILTINS.includes(p) && !d.args.some((a) => a.name === p));
  const canSave = d.name && d.description.trim() && (d.kind === 'connector' ? selected : d.kind === 'sql' ? d.query.trim() : d.url.trim());
  const [request, setRequest] = useState('');
  const [samples, setSamples] = useState<{ key: number; values: Record<string, string> }>({ key: 0, values: {} });
  const generate = useMutation({
    mutationFn: () => api<Generated>('/custom-tools/generate', { method: 'POST', body: { request: request.trim(), ...(d.kind !== 'connector' ? { kind: d.kind } : {}) } }),
    onSuccess: (r) => {
      const g = r.draft;
      const required = g.config.required ?? Object.keys(g.config.args ?? {});
      setDraft({
        ...d, kind: g.kind, name: g.name, description: g.description,
        query: g.kind === 'sql' ? g.config.query ?? '' : d.query,
        method: g.config.method ?? d.method, url: g.kind === 'api' ? g.config.url ?? '' : d.url, resultPath: g.config.result_path ?? '',
        mutating: g.config.mutating ?? false,
        args: Object.entries(g.config.args ?? {}).map(([name, type]) => ({ name, type, required: required.includes(name) })),
      });
      setSamples((s) => ({ key: s.key + 1, values: g.sample_args }));
    },
  });

  return (
    <form className="space-y-4 rounded-lg border border-border p-3" onSubmit={(e) => { e.preventDefault(); if (canSave && !saving) onSave(); }}>
      {isNew && d.kind !== 'connector' && (
        <section className="rounded-lg border border-brand-400/30 bg-brand-500/5 p-3 space-y-2" aria-labelledby="tool-generate">
          <h3 id="tool-generate" className="text-sm font-medium flex items-center gap-1.5"><Sparkles size={14} className="text-brand-300" /> Describe it, and the agent drafts it</h3>
          <label htmlFor="tool-request" className="sr-only">What should the tool do?</label>
          <Textarea id="tool-request" rows={2} maxLength={1000} value={request} onChange={(e) => setRequest(e.target.value)}
            placeholder={d.kind === 'sql' ? "How many orders this customer placed in the last 30 days, and their total" : 'Check loyalty points at https://loyalty.example.com/api/points?phone=…'} />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={request.trim().length < 8 || generate.isPending} onClick={() => generate.mutate()}>
              <Sparkles size={13} /> {generate.isPending ? 'Drafting… (up to a minute)' : 'Generate'}
            </Button>
            <span className="text-[11px] text-muted">{d.kind === 'sql' ? 'Writes a read-only query over the tables listed below.' : 'Name the service or URL; the secret stays yours to add.'} Check every field before you save.</span>
          </div>
          <FormStatus error={generate.error} />
          {generate.data?.error && <p role="alert" className="text-xs text-warning">Needs a fix before saving: {generate.data.error}</p>}
          {generate.data && !generate.data.error && <p role="status" className="text-xs text-success">Drafted{generate.data.model ? ` by ${generate.data.model}` : ''}. Sample values are in Try it below.</p>}
        </section>
      )}
      <fieldset className="grid gap-2 sm:grid-cols-3" disabled={!isNew}>
        <legend className="text-sm font-medium mb-2">What the tool does</legend>
        {kinds.map((k) => (
          <label key={k.key} className={cn('flex gap-2 rounded-lg border px-3 py-2 text-sm cursor-pointer', d.kind === k.key ? 'border-brand-400/60 bg-brand-500/10' : 'border-border hover:border-border-2', !isNew && 'cursor-default opacity-80')}>
            <input type="radio" name="tool-kind" className="sr-only" checked={d.kind === k.key} onChange={() => set({ kind: k.key })} />
            <k.icon size={16} className="mt-0.5 shrink-0 text-muted" aria-hidden />
            <span><span className="font-medium">{k.label}</span><span className="block text-[11px] text-muted leading-snug">{k.help}</span></span>
          </label>
        ))}
      </fieldset>

      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <Field label="Tool name" hint={`Saved as ${PREFIX}${d.name || 'name'}.`}>
          {(p) => <Input {...p} required readOnly={!isNew} pattern="[a-z][a-z0-9_]{1,62}" maxLength={63} placeholder="loyalty_points" value={d.name} onChange={(e) => set({ name: e.target.value.toLowerCase() })} />}
        </Field>
        <Field label="Description for the agent" hint="When to use it and what it returns. The agent picks tools by this text.">
          {(p) => <Textarea {...p} required rows={2} maxLength={500} placeholder="Looks up the customer's loyalty points. Use when they ask how many points or rewards they have." value={d.description} onChange={(e) => set({ description: e.target.value })} />}
        </Field>
      </div>

      {d.kind === 'connector' && (
        <Field label="Connector" hint={selected ? `${selected.mutating ? 'Changes data: the agent asks the customer to confirm first.' : 'Read only.'} Arguments: ${Object.keys(selected.args).join(', ') || 'none'}.` : 'Set up by the server admin in CUSTOM_TOOL_CONNECTORS.'}>
          {(p) => (
            <Select {...p} required value={d.connector} onChange={(e) => set({ connector: e.target.value })}>
              <option value="">Choose a connector</option>
              {connectors.map((c) => <option key={c.id} value={c.id}>{c.type.toUpperCase()} · {c.id}</option>)}
            </Select>
          )}
        </Field>
      )}

      {d.kind === 'api' && (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-[110px_minmax(0,1fr)]">
            <Field label="Method">
              {(p) => <Select {...p} value={d.method} onChange={(e) => { const m = e.target.value as Draft['method']; set({ method: m, mutating: m === 'POST' }); }}><option>GET</option><option>POST</option></Select>}
            </Field>
            <Field label="URL" hint="Put {{argument}} where a value goes, for example /points/{{customer_phone}}. Other arguments go in the query string (GET) or JSON body (POST).">
              {(p) => <Input {...p} required className="font-mono text-xs" placeholder="https://api.example.com/points/{{customer_phone}}" value={d.url} onChange={(e) => set({ url: e.target.value })} />}
            </Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Secret header" hint="Sent with every call.">
              {(p) => <Input {...p} className="font-mono text-xs" value={d.secretHeader} onChange={(e) => set({ secretHeader: e.target.value })} />}
            </Field>
            <Field label="Secret value" hint={saved?.has_secret ? 'Saved; leave empty to keep it.' : 'For example: Bearer abc123. Never shown again.'}>
              {(p) => <Input {...p} type="password" autoComplete="off" disabled={d.clearSecret} value={d.secret} onChange={(e) => set({ secret: e.target.value })} />}
            </Field>
            <Field label="Result path" hint="Only this part of the answer, e.g. data.points.">
              {(p) => <Input {...p} className="font-mono text-xs" placeholder="data.items" value={d.resultPath} onChange={(e) => set({ resultPath: e.target.value })} />}
            </Field>
          </div>
          <div className="flex flex-wrap gap-4 text-xs">
            {saved?.has_secret && <label className="flex items-center gap-2"><input type="checkbox" checked={d.clearSecret} onChange={(e) => set({ clearSecret: e.target.checked, secret: '' })} /> Remove the saved secret</label>}
            <label className="flex items-center gap-2"><input type="checkbox" checked={d.mutating} onChange={(e) => set({ mutating: e.target.checked })} /> Changes data: the agent asks the customer to confirm first</label>
          </div>
        </div>
      )}

      {d.kind === 'sql' && (
        <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_220px]">
          <Field label="Query" hint='One SELECT over the Alayon POS tables. Quote table and column names ("Sale"."totalCents"); money is in centavos. Put {{argument}} where a value goes; it is passed safely, never pasted into the SQL. {{customer_id}} is the POS customer. Read only, this store&apos;s rows only, up to 50 rows.'>
            {(p) => <Textarea {...p} required rows={7} spellCheck={false} className="font-mono text-xs" placeholder={EXAMPLE_SQL} value={d.query} onChange={(e) => set({ query: e.target.value })} />}
          </Field>
          <div className="text-xs">
            <div className="text-muted mb-1">Alayon POS tables you can read</div>
            <ul className="max-h-48 overflow-y-auto rounded-lg border border-border divide-y divide-border">
              {tables.map((t) => (
                <li key={t.table} className="px-2 py-1">
                  <details>
                    <summary className="font-mono cursor-pointer">{t.table}</summary>
                    <p className="font-mono text-[11px] text-muted-2 break-words">{t.columns.join(', ')}</p>
                    {t.note && <p className="text-[11px] text-muted mt-0.5">{t.note}</p>}
                  </details>
                </li>
              ))}
              {!tables.length && <li className="px-2 py-1 text-muted-2">The table list did not load.</li>}
            </ul>
          </div>
        </div>
      )}

      {d.kind !== 'connector' && (
        <ArgsEditor args={d.args} onChange={(args) => set({ args })} unknown={unknown} />
      )}

      {d.kind !== 'connector' && <TestPanel key={samples.key} draft={d} toolName={isNew ? undefined : PREFIX + d.name} initial={samples.values} />}

      <div className="flex items-center gap-2">
        <FormStatus className="mr-auto" error={error} />
        <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
        <Button type="submit" disabled={!canSave || saving}>{saving ? 'Saving…' : 'Save tool'}</Button>
      </div>
    </form>
  );
}

function ArgsEditor({ args, onChange, unknown }: { args: Arg[]; onChange: (a: Arg[]) => void; unknown: string[] }) {
  const update = (i: number, patch: Partial<Arg>) => onChange(args.map((a, j) => (j === i ? { ...a, ...patch } : a)));
  return (
    <section className="space-y-2" aria-labelledby="tool-args">
      <div className="flex flex-wrap items-baseline gap-2">
        <h3 id="tool-args" className="text-sm font-medium">Arguments</h3>
        <span className="text-[11px] text-muted">The agent fills these from the conversation. Name them like the intent&apos;s slots (quantity, product, date) so a missing one is asked for. Filled in for you: {BUILTINS.map((b) => `{{${b}}}`).join(', ')}.</span>
      </div>
      {args.map((a, i) => (
        <div key={i} className="flex flex-wrap items-center gap-2">
          <div className="w-44"><Input aria-label="Argument name" className="h-8 font-mono text-xs" pattern="[a-z][a-z0-9_]*" value={a.name} onChange={(e) => update(i, { name: e.target.value.toLowerCase() })} /></div>
          <div className="w-28"><Select aria-label={`Type of ${a.name || 'argument'}`} className="h-8 text-xs" value={a.type} onChange={(e) => update(i, { type: e.target.value as ArgType })}>
            <option value="string">text</option><option value="number">number</option><option value="boolean">yes/no</option>
          </Select></div>
          <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" checked={a.required} onChange={(e) => update(i, { required: e.target.checked })} /> required</label>
          <Button type="button" size="sm" variant="ghost" aria-label={`Remove ${a.name || 'argument'}`} onClick={() => onChange(args.filter((_, j) => j !== i))}><X size={13} /></Button>
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="secondary" onClick={() => onChange([...args, { name: '', type: 'string', required: true }])}><Plus size={13} /> Add argument</Button>
        {unknown.map((u) => (
          <Button key={u} type="button" size="sm" variant="ghost" onClick={() => onChange([...args, { name: u, type: 'string', required: true }])}>
            <Plus size={13} /> Add <span className="font-mono">{u}</span> (used above)
          </Button>
        ))}
      </div>
    </section>
  );
}

function TestPanel({ draft: d, toolName, initial = {} }: { draft: Draft; toolName?: string; initial?: Record<string, string> }) {
  const [values, setValues] = useState<Record<string, string>>(initial);
  const [phone, setPhone] = useState('');
  const run = useMutation({
    mutationFn: () => api<TestResult>('/custom-tools/test', {
      method: 'POST',
      body: {
        kind: d.kind, config: configOf(d), args: Object.fromEntries(d.args.filter((a) => a.name).map((a) => [a.name, values[a.name] ?? ''])),
        ...(toolName ? { name: toolName } : {}), ...(d.secret ? { secret: d.secret } : d.clearSecret ? { secret: null } : {}),
        ...(phone ? { customer_phone: phone } : {}),
      },
    }),
  });
  const r = run.data;
  const usesPhone = placeholders(d.kind === 'sql' ? d.query : d.url).includes('customer_phone');
  return (
    <section className="rounded-lg bg-surface-2/60 p-3 space-y-2" aria-labelledby="tool-test">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id="tool-test" className="text-sm font-medium mr-auto">Try it</h3>
        <Button type="button" size="sm" variant="secondary" disabled={run.isPending} onClick={() => run.mutate()}><Play size={13} /> {run.isPending ? 'Running…' : 'Run test'}</Button>
      </div>
      <p className="text-[11px] text-muted">Runs this draft once with the values below. {d.kind === 'api' && d.method === 'POST' ? 'A POST really calls the service.' : 'Nothing is saved.'}</p>
      {(d.args.some((a) => a.name) || usesPhone) && (
        <div className="flex flex-wrap gap-2">
          {d.args.filter((a) => a.name).map((a) => (
            <label key={a.name} className="text-xs"><span className="block text-muted font-mono">{a.name}</span>
              <div className="w-40"><Input className="h-8 text-xs" value={values[a.name] ?? ''} onChange={(e) => setValues({ ...values, [a.name]: e.target.value })} /></div>
            </label>
          ))}
          {usesPhone && (
            <label className="text-xs"><span className="block text-muted font-mono">customer_phone</span>
              <div className="w-40"><Input className="h-8 text-xs" placeholder="9175550548" value={phone} onChange={(e) => setPhone(e.target.value)} /></div>
            </label>
          )}
        </div>
      )}
      <FormStatus error={run.error} />
      {r && (
        <div role="status" className="space-y-1">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Badge tone={r.ok ? 'green' : 'red'}>{r.ok ? 'worked' : 'failed'}</Badge>
            <span>{r.message}</span><span className="text-muted-2">{r.ms} ms</span>
          </div>
          {r.error && <p className="text-xs text-danger font-mono break-words">{r.error}</p>}
          {r.data != null && <pre className="max-h-56 overflow-auto rounded-md border border-border bg-surface p-2 text-[11px] font-mono">{JSON.stringify(r.data, null, 2)}</pre>}
          {r.ok && <p className="text-[11px] text-muted">This is what the agent will see. Save the tool, then add it to an intent in <Link href="/intents" className="text-brand-300 hover:underline">Intents</Link>.</p>}
        </div>
      )}
    </section>
  );
}
