'use client';
// A tool's whole definition as JSON (api/src/tools/definition.js), for what the simple forms do
// not cover: several steps, the POS connection, a reply mapping, saves, the cache, staff only.
// The server checks it on save and names what is wrong.
import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Textarea } from '@/components/ui/Input';
import type { ToolDefinition } from '@/lib/api/studio';

export const FIELD_HELP: [string, string][] = [
  ['inputs', 'What the agent fills: { "properties": { "quantity": { "type": "number" } }, "required": ["quantity"] }'],
  ['effect', '"read", or "write" when the tool changes data: the customer confirms first.'],
  ['audience', '"staff" keeps the tool off customer Channels.'],
  ['cache_ttl_s', 'Seconds a read result is reused in the conversation instead of calling again.'],
  ['saves', 'Outputs kept as slots: { "order_id": "reference" }.'],
  ['config.steps', 'Calls in order: { "method": "GET", "path": "/catalog", "as": "catalog" }; later steps read {{steps.catalog.field}}.'],
  ['config.output', 'The reply mapping: from, where, fields, keep, limit, message.'],
];

export function ToolDefinitionEditor({ definition, title, onSave, onCancel, saving, error, lockName = true }: {
  definition: ToolDefinition | Record<string, unknown>;
  title: string;
  onSave: (def: Record<string, unknown>) => void;
  onCancel: () => void;
  saving: boolean;
  error: string | null;
  lockName?: boolean;
}) {
  const [text, setText] = useState(() => JSON.stringify(definition, null, 2));
  const [parseError, setParseError] = useState<string | null>(null);
  const submit = () => {
    let parsed: Record<string, unknown>;
    try { parsed = JSON.parse(text) as Record<string, unknown>; } catch (e) { setParseError(`Not valid JSON: ${(e as Error).message}`); return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { setParseError('A definition is one JSON object.'); return; }
    if (lockName && parsed.name !== (definition as { name?: string }).name) { setParseError(`Keep the name ${(definition as { name?: string }).name}.`); return; }
    setParseError(null);
    onSave(parsed);
  };
  return (
    <div className="mt-3 space-y-2 rounded-lg border border-border bg-surface-2 p-3">
      <div className="text-xs font-medium">{title}</div>
      <Textarea aria-label="Tool definition (JSON)" rows={18} spellCheck={false} className="font-mono text-[11px]" value={text}
        onChange={(e) => { setText(e.target.value); setParseError(null); }} />
      <details className="text-[11px] text-muted">
        <summary className="cursor-pointer">What each field does</summary>
        <ul className="mt-1 space-y-0.5">{FIELD_HELP.map(([k, v]) => <li key={k}><span className="font-mono text-fg">{k}</span>: {v}</li>)}</ul>
      </details>
      {(parseError || error) && <p role="alert" className="text-xs text-danger">{parseError || error}</p>}
      <div className="flex gap-2">
        <Button size="sm" disabled={saving} onClick={submit}>{saving ? 'Saving…' : 'Save definition'}</Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}
