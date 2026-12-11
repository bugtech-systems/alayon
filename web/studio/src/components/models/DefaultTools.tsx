'use client';
// The Alayon Studio default tools for this store, with the store's own settings
// (api GET/PUT/DELETE /tools/defaults, ai_tool_settings): rewrite the description the agent
// reads, add guidance on using the tool and its results, remove a tool or put it back.
// Edit tool changes the tool itself (its definition: calls, inputs, saves, cache): the store's
// copy then runs instead of the shipped one, and Reset brings the shipped tool back.
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Braces, FlaskConical, PencilLine, RotateCcw, Trash2, Undo2 } from 'lucide-react';
import { Card, CardTitle } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Empty } from '@/components/ui/Empty';
import { Field } from '@/components/ui/Field';
import { Textarea } from '@/components/ui/Input';
import { Loading, LoadError } from '@/components/ui/State';
import { ToolTester } from '@/components/models/ToolTester';
import { defaultToolsApi, intentsApi, toolArgs, toolsApi, type DefaultTool } from '@/lib/api/studio';
import { ApiError } from '@/lib/api/client';
import { ToolDefinitionEditor } from '@/components/models/ToolDefinitionEditor';
import { ToolBundleActions } from '@/components/models/ToolBundleActions';
import { dateTime } from '@/lib/format';

const typeLabel = (t: string) => t.toLowerCase().replace(/_/g, ' ');
type Draft = { description: string; guidance: string };

function ToolEditor({ tool, onCancel, onSave, saving, error }: {
  tool: DefaultTool; onCancel: () => void; onSave: (d: Draft) => void; saving: boolean; error: string | null;
}) {
  const [draft, setDraft] = useState<Draft>({ description: tool.description, guidance: tool.guidance ?? '' });
  const tooLong = draft.description.length > 600 ? 'Keep it under 600 characters.' : !draft.description.trim() ? 'The agent needs a description to pick this tool.' : null;
  return (
    <form className="mt-3 space-y-3 rounded-lg border border-border bg-surface-2 p-3"
      onSubmit={(e) => { e.preventDefault(); if (!tooLong) onSave(draft); }}>
      <Field label="Description the agent reads" error={tooLong}
        hint="When to use the tool, in your words. The agent picks tools by this text.">
        {(p) => <Textarea {...p} rows={2} value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />}
      </Field>
      {draft.description.trim() !== tool.shipped_description && (
        <p className="text-xs text-muted">Shipped: <span className="text-fg">{tool.shipped_description}</span>{' '}
          <button type="button" className="underline hover:text-brand-300" onClick={() => setDraft({ ...draft, description: tool.shipped_description })}>Use this</button></p>
      )}
      <Field label="Guidance (optional)" error={draft.guidance.length > 1000 ? 'Keep it under 1000 characters.' : null}
        hint="How to use the results in a reply, e.g. 'Name at most three items, cheapest first.' The reply writer sees it with every result.">
        {(p) => <Textarea {...p} rows={2} value={draft.guidance} onChange={(e) => setDraft({ ...draft, guidance: e.target.value })} />}
      </Field>
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={saving || Boolean(tooLong) || draft.guidance.length > 1000}>{saving ? 'Saving…' : 'Save'}</Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

export function DefaultTools({ canWrite }: { canWrite: boolean }) {
  const client = useQueryClient();
  const [testing, setTesting] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [editingDef, setEditingDef] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const tools = useQuery({ queryKey: ['default-tools'], queryFn: ({ signal }) => defaultToolsApi.list(signal) });
  const intents = useQuery({ queryKey: ['intent-catalog'], queryFn: ({ signal }) => intentsApi.list(signal) });
  const usedBy = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const i of intents.data?.data ?? []) {
      const names = new Set([i.tool_name, ...(((i.metadata?.tool_names as string[] | undefined) ?? []))].filter(Boolean) as string[]);
      for (const n of names) map.set(n, [...(map.get(n) ?? []), i.name]);
    }
    return map;
  }, [intents.data]);
  // The agent's tool list and the intent form's tool picker read /tools; refresh them too.
  const refresh = () => Promise.all(['default-tools', 'tool-specs', 'tools'].map((k) => client.invalidateQueries({ queryKey: [k] })));
  const save = useMutation({
    mutationFn: ({ name, body }: { name: string; body: Parameters<typeof defaultToolsApi.save>[1] }) => defaultToolsApi.save(name, body),
    onSuccess: async () => { setEditing(null); setConfirmRemove(null); await refresh(); },
  });
  const reset = useMutation({
    mutationFn: (name: string) => defaultToolsApi.reset(name),
    onSuccess: async () => { setEditing(null); setEditingDef(null); await refresh(); },
  });
  const saveDef = useMutation({
    mutationFn: ({ name, def }: { name: string; def: Record<string, unknown> }) => toolsApi.saveDefault(name, def),
    onSuccess: async () => { setEditingDef(null); await refresh(); },
  });

  if (tools.isLoading) return <Card><Loading rows={4} /></Card>;
  if (tools.isError) return <Card><LoadError what="the default tools" error={tools.error} onRetry={() => tools.refetch()} /></Card>;
  const all = tools.data?.tools ?? [];
  const storeType = tools.data?.business_type ?? null;
  const active = all.filter((t) => t.enabled);
  const removed = all.filter((t) => !t.enabled);
  const busy = save.isPending || reset.isPending;
  const errorOf = (name: string) => (save.variables?.name === name && save.error ? (save.error as Error).message : null);

  const row = (t: DefaultTool) => {
    const users = usedBy.get(t.name) ?? [];
    return (
      <li key={t.name} className={`px-4 py-3 ${t.enabled ? '' : 'opacity-75'}`}>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={`font-mono text-sm ${t.enabled ? '' : 'line-through'}`}>{t.name}</span>
          {t.mutating ? <Badge tone="yellow"><PencilLine size={11} /> writes POS data</Badge> : <Badge tone="green">read only</Badge>}
          {t.business_types?.length ? <Badge>{t.business_types.map(typeLabel).join(', ')}</Badge> : <Badge>every store</Badge>}
          {!t.enabled && <Badge tone="red">removed</Badge>}
          {t.customized && <Badge tone="purple" title={t.updated_at ? `Changed ${dateTime(t.updated_at)}${t.updated_by ? ` by ${t.updated_by}` : ''}` : undefined}>customized</Badge>}
          {t.edited && <Badge tone="purple" title="This store's copy of the tool runs instead of the shipped one">your copy</Badge>}
          {t.audience === 'staff' && <Badge tone="blue" title="Not offered on customer Channels">staff only</Badge>}
          {!!t.cache_ttl_s && <Badge title="A result this fresh is reused in the conversation">reuses {t.cache_ttl_s}s</Badge>}
          {users.map((n) => <Badge key={n} tone="brand" className="font-mono">{n}</Badge>)}
          <span className="ml-auto flex flex-wrap gap-1">
            {t.enabled && <Button size="sm" variant={testing === t.name ? 'secondary' : 'ghost'} aria-expanded={testing === t.name}
              onClick={() => setTesting(testing === t.name ? null : t.name)}><FlaskConical size={12} aria-hidden /> Test</Button>}
            {canWrite && t.enabled && <Button size="sm" variant="ghost" aria-expanded={editing === t.name}
              onClick={() => { save.reset(); setEditing(editing === t.name ? null : t.name); }}><PencilLine size={12} aria-hidden /> Edit</Button>}
            {canWrite && t.enabled && t.definition && <Button size="sm" variant="ghost" aria-expanded={editingDef === t.name} title="Change the tool itself: its calls, inputs, saves and cache"
              onClick={() => { saveDef.reset(); setEditingDef(editingDef === t.name ? null : t.name); }}><Braces size={12} aria-hidden /> Edit tool</Button>}
            {canWrite && t.customized && <Button size="sm" variant="ghost" disabled={busy} title="Back to the shipped tool: its description, no guidance, and no copy of your own"
              onClick={() => reset.mutate(t.name)}><RotateCcw size={12} aria-hidden /> Reset</Button>}
            {canWrite && t.enabled && <Button size="sm" variant="ghost" disabled={busy}
              onClick={() => setConfirmRemove(confirmRemove === t.name ? null : t.name)}><Trash2 size={12} aria-hidden /> Remove</Button>}
            {canWrite && !t.enabled && <Button size="sm" variant="secondary" disabled={busy}
              onClick={() => save.mutate({ name: t.name, body: { enabled: true } })}><Undo2 size={12} aria-hidden /> Restore</Button>}
          </span>
        </div>
        <p className="text-xs text-muted mt-1">{t.description}</p>
        {t.guidance && <p className="text-xs mt-1"><span className="text-muted">Guidance: </span>{t.guidance}</p>}
        {!!t.endpoints?.length && (
          <p className="text-xs mt-1"><span className="text-muted">Alayon POS API: </span>
            {t.endpoints.map((e) => <span key={e} className="font-mono mr-2">{e}</span>)}
          </p>
        )}
        {toolArgs(t).length > 0 && (
          <p className="text-xs mt-1"><span className="text-muted">Arguments: </span>
            {toolArgs(t).map((a) => <span key={a} className="font-mono mr-2">{a}{t.requires.includes(a) ? '*' : ''}</span>)}
          </p>
        )}
        {confirmRemove === t.name && (
          <div role="alertdialog" aria-label={`Remove ${t.name}`} className="mt-3 rounded-lg border border-danger/40 bg-danger/10 p-3 text-sm">
            <p>Remove <span className="font-mono">{t.name}</span> for this store? The agent stops calling it{users.length
              ? <>, and {users.length === 1 ? 'the intent' : `these ${users.length} intents`} <span className="font-mono">{users.join(', ')}</span> will answer without it</> : ''}.
              {' '}You can restore it here at any time.</p>
            {errorOf(t.name) && <p role="alert" className="mt-1 text-xs text-danger">{errorOf(t.name)}</p>}
            <div className="mt-2 flex gap-2">
              <Button size="sm" variant="danger" disabled={busy} onClick={() => save.mutate({ name: t.name, body: { enabled: false } })}>Remove tool</Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmRemove(null)}>Keep it</Button>
            </div>
          </div>
        )}
        {editing === t.name && <ToolEditor tool={t} saving={save.isPending} error={errorOf(t.name)} onCancel={() => setEditing(null)}
          onSave={(d) => save.mutate({ name: t.name, body: { description: d.description.trim(), guidance: d.guidance.trim() || null } })} />}
        {editingDef === t.name && t.definition && (
          <ToolDefinitionEditor definition={t.definition} title={t.edited ? "This store's copy of the tool" : 'Save a copy of the tool for this store'}
            saving={saveDef.isPending} error={saveDef.error ? (saveDef.error instanceof ApiError ? saveDef.error.message : 'Could not save') : null}
            onCancel={() => setEditingDef(null)} onSave={(def) => saveDef.mutate({ name: t.name, def })} />
        )}
        {!!t.saves && Object.keys(t.saves).length > 0 && (
          <p className="text-xs mt-1"><span className="text-muted">Saves as slots: </span>
            {Object.entries(t.saves).map(([slot, field]) => <span key={slot} className="font-mono mr-2">{slot} ← {field}</span>)}
          </p>
        )}
        {testing === t.name && <ToolTester tool={t} canWrite={canWrite} onClose={() => setTesting(null)} />}
      </li>
    );
  };

  return (
    <Card>
      <CardTitle
        actions={<ToolBundleActions canImport={canWrite} />}
        title="Alayon Studio default tools"
        sub={`Read and act on this store's data through the Alayon POS API, with the POS's own permissions and rules${storeType ? `. Shown for a ${typeLabel(storeType)} store` : ''}. Edit a tool's description and guidance, or remove the ones this store does not use. An intent must list a tool before the agent calls it.`}
      />
      {!all.length
        ? <Empty title="No default tools" description="The POS connection is off (POS_API_URL), so the agent has no store data tools." />
        : <>
          <ul className="divide-y divide-border border-t border-border">{active.map(row)}</ul>
          {removed.length > 0 && <>
            <h3 className="border-t border-border px-4 pt-3 pb-1 text-xs font-medium text-muted">Removed for this store ({removed.length})</h3>
            <ul className="divide-y divide-border">{removed.map(row)}</ul>
          </>}
        </>}
      {reset.error && <p role="alert" className="px-4 pb-3 text-xs text-danger">{(reset.error as Error).message}</p>}
    </Card>
  );
}
