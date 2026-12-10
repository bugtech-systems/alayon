'use client';
// Custom tools: a name and a description the agent reads, bound to a connector the server
// admin configured (CUSTOM_TOOL_CONNECTORS: an HTTP API, an MCP server or a fixed SQL query).
// Saved tools join the tool registry; an intent must list one before the agent can call it.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { api } from '@/lib/api/client';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card, CardBody, CardTitle } from '@/components/ui/Card';
import { Field } from '@/components/ui/Field';
import { Input, Textarea } from '@/components/ui/Input';
import { Select } from '@/components/ui/Select';
import { FormStatus, Loading, LoadError } from '@/components/ui/State';

type Tool = { name: string; connector: string; description: string };
type Connector = { id: string; type: 'api' | 'mcp' | 'sql'; mutating: boolean; args: Record<string, string> };
const labels = { api: 'API', mcp: 'MCP', sql: 'SQL' } as const;
const PREFIX = 'custom.';

export function CustomTools() {
  const client = useQueryClient();
  const [editing, setEditing] = useState<string | null>(null); // tool name, '' for a new one
  const [name, setName] = useState('');
  const [connector, setConnector] = useState('');
  const [description, setDescription] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['custom-tools'],
    queryFn: ({ signal }) => api<{ tools: Tool[]; connectors: Connector[] }>('/custom-tools', { signal }),
  });
  const refresh = () => Promise.all(['custom-tools', 'tool-specs', 'tools'].map((k) => client.invalidateQueries({ queryKey: [k] })));
  const save = useMutation({
    mutationFn: () => api(`/custom-tools/${encodeURIComponent(PREFIX + name.trim())}`, { method: 'PUT', body: { connector, description: description.trim() } }),
    onSuccess: async () => { await refresh(); setEditing(null); },
  });
  const remove = useMutation({
    mutationFn: (tool: string) => api(`/custom-tools/${encodeURIComponent(tool)}`, { method: 'DELETE' }),
    onSuccess: async () => { setConfirmDelete(null); await refresh(); },
  });

  function open(tool?: Tool) {
    setEditing(tool?.name ?? '');
    setName(tool ? tool.name.slice(PREFIX.length) : '');
    setConnector(tool?.connector ?? '');
    setDescription(tool?.description ?? '');
    save.reset();
  }

  const connectors = query.data?.connectors ?? [];
  const tools = query.data?.tools ?? [];
  const selected = connectors.find(({ id }) => id === connector);
  return (
    <Card>
      <CardTitle title="Custom tools" sub="Your own API, MCP or SQL calls for the agent. Add a tool to an intent to let the agent use it."
        actions={connectors.length > 0 && editing === null ? <Button size="sm" onClick={() => open()}><Plus size={14} /> New tool</Button> : undefined} />
      <CardBody className="space-y-4">
        {query.isLoading ? <Loading rows={2} /> : query.isError ? <LoadError what="the custom tools" error={query.error} onRetry={() => query.refetch()} className="p-0" /> : <>
          {connectors.length === 0 && (
            <p className="text-sm text-muted">
              No connectors are set up for this store. The server admin adds them in the API&apos;s <code className="font-mono text-xs">CUSTOM_TOOL_CONNECTORS</code> setting
              (an HTTP API, an MCP server or a read-only SQL query); see docs/studio.md.
            </p>
          )}
          {tools.length > 0 && (
            <ul className="divide-y divide-border rounded-lg border border-border">
              {tools.map((tool) => {
                const c = connectors.find(({ id }) => id === tool.connector);
                return (
                  <li key={tool.name} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-sm">{tool.name}</span>
                        {c ? <Badge tone="blue">{labels[c.type]} · {c.id}</Badge> : <Badge tone="yellow">connector missing</Badge>}
                        {c?.mutating && <Badge tone="yellow">asks to confirm</Badge>}
                      </div>
                      <p className="text-xs text-muted mt-0.5">{tool.description}</p>
                    </div>
                    {confirmDelete === tool.name ? <>
                      <Button size="sm" variant="danger" disabled={remove.isPending} onClick={() => remove.mutate(tool.name)}>{remove.isPending ? 'Deleting…' : 'Delete'}</Button>
                      <Button size="sm" variant="secondary" onClick={() => setConfirmDelete(null)}>Keep</Button>
                    </> : <>
                      <Button size="sm" variant="secondary" disabled={editing !== null} onClick={() => open(tool)}>Edit</Button>
                      <Button size="sm" variant="ghost" aria-label={`Delete ${tool.name}`} onClick={() => { remove.reset(); setConfirmDelete(tool.name); }}><Trash2 size={14} /></Button>
                    </>}
                  </li>
                );
              })}
            </ul>
          )}
          <FormStatus error={remove.error} />
          {editing !== null && (
            <form className="space-y-3 rounded-lg border border-border p-3" onSubmit={(e) => { e.preventDefault(); if (selected && description.trim() && !save.isPending) save.mutate(); }}>
              <Field label="Tool name" hint={`Saved as ${PREFIX}${name || 'name'}. Lowercase letters, digits and underscores.`}>
                {(p) => <Input {...p} required readOnly={editing !== ''} pattern="[a-z][a-z0-9_]{1,62}" maxLength={63} value={name} onChange={(e) => setName(e.target.value)} />}
              </Field>
              <Field label="Connector" hint={selected ? `${selected.mutating ? 'Changes data: the agent asks the customer to confirm first.' : 'Read only.'} Arguments: ${Object.keys(selected.args).join(', ') || 'none'}.` : undefined}>
                {(p) => (
                  <Select {...p} required value={connector} onChange={(e) => setConnector(e.target.value)}>
                    <option value="">Choose a connector</option>
                    {connectors.map((c) => <option key={c.id} value={c.id}>{labels[c.type]} · {c.id}</option>)}
                  </Select>
                )}
              </Field>
              <Field label="Description for the agent" hint="When to use it and what it returns. The agent picks tools by this text.">
                {(p) => <Textarea {...p} required rows={3} maxLength={500} value={description} onChange={(e) => setDescription(e.target.value)} />}
              </Field>
              <div className="flex items-center gap-2">
                <FormStatus className="mr-auto" error={save.error} />
                <Button type="button" variant="secondary" onClick={() => setEditing(null)}>Cancel</Button>
                <Button type="submit" disabled={!selected || save.isPending}>{save.isPending ? 'Saving…' : 'Save tool'}</Button>
              </div>
            </form>
          )}
        </>}
      </CardBody>
    </Card>
  );
}
