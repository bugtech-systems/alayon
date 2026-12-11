'use client';
// Test an Alayon Studio default tool against this store's POS, the way the agent would call it.
// Reads run at once. A write tool first runs its read-only check (its `preview` tool, e.g. order_quote
// for order_create); writing for real needs a second, explicit confirmation and an owner or manager.
// Every test lands in the Tool log as channel "studio".
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { FlaskConical, PencilLine } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Badge } from '@/components/ui/Badge';
import { modelsApi, type ToolRunResult, type ToolSpec } from '@/lib/api/studio';
import { duration } from '@/lib/format';
import { ToolCallDetail } from './ToolCallDetail';

type ArgType = 'string' | 'number' | 'boolean' | 'phone' | string;

function argTypes(t: ToolSpec): [string, ArgType][] {
  if (!t.args) return [];
  if (Array.isArray(t.args)) return t.args.map((a) => [a, 'string']);
  return Object.entries(t.args).map(([k, v]) => [k, typeof v === 'string' ? v : ((v as { type?: string })?.type ?? 'string')]);
}

function toArgs(types: [string, ArgType][], values: Record<string, string>) {
  const out: Record<string, unknown> = {};
  for (const [name, type] of types) {
    const raw = values[name];
    if (raw === undefined || raw === '') continue;
    if (type === 'number') out[name] = Number(raw);
    else if (type === 'boolean') out[name] = raw === 'true';
    else out[name] = raw;
  }
  return out;
}

const newKey = () => `studio-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

export function ToolTester({ tool, canWrite, onClose }: { tool: ToolSpec; canWrite: boolean; onClose: () => void }) {
  const types = argTypes(tool);
  const [values, setValues] = useState<Record<string, string>>({});
  const [confirmText, setConfirmText] = useState('');
  const [last, setLast] = useState<{ title: string; args: Record<string, unknown>; result: ToolRunResult } | null>(null);
  const [pending, setPending] = useState<ToolRunResult | null>(null);

  const run = useMutation({
    mutationFn: async (kind: 'read' | 'check' | 'preview' | 'commit') => {
      const args = toArgs(types, values);
      if (kind === 'read') return { title: 'Result', args, result: await modelsApi.runTool(tool.name, args) };
      if (kind === 'check') return { title: `Check with ${tool.preview} (nothing written)`, args, result: await modelsApi.runTool(tool.preview!, args) };
      if (kind === 'preview') {
        const result = await modelsApi.previewTool(tool.name, args);
        setPending(result); setConfirmText('');
        return { title: 'Ready to write: confirm below', args, result: { ...result, message: 'Nothing is written until you confirm.' } };
      }
      const result = await modelsApi.runTool(tool.name, args, {
        confirm_token: pending!.confirm_token!, idempotency_key: newKey(),
        ...(pending?.requires_confirm_text ? { confirm_text: confirmText } : {}),
      });
      setPending(null);
      return { title: 'Written to the POS', args, result };
    },
    onSuccess: setLast,
  });
  const error = run.error instanceof Error ? run.error.message : null;

  return (
    <div className="mt-3 rounded-lg border border-border bg-surface-2/40 p-3 space-y-3" role="region" aria-label={`Test ${tool.name}`}>
      <div className="flex items-center gap-2">
        <FlaskConical size={14} aria-hidden />
        <h3 className="text-sm font-medium mr-auto">Test {tool.name} on this store&apos;s POS</h3>
        <Button size="sm" variant="ghost" onClick={onClose}>Close</Button>
      </div>
      {types.length ? (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {types.map(([name, type]) => (
            <label key={name} className="space-y-1 text-xs">
              <span className="block text-muted font-mono">{name}{tool.requires.includes(name) ? '*' : ''} <span className="text-muted-2">({type})</span></span>
              {type === 'boolean' ? (
                <select className="h-9 w-full rounded-lg border border-border bg-surface px-2 text-sm" value={values[name] ?? ''}
                  onChange={(e) => setValues({ ...values, [name]: e.target.value })}>
                  <option value="">not set</option><option value="true">true</option><option value="false">false</option>
                </select>
              ) : (
                <Input type={type === 'number' ? 'number' : type === 'phone' ? 'tel' : 'text'} value={values[name] ?? ''}
                  placeholder={type === 'phone' ? '09171234567' : ''} onChange={(e) => setValues({ ...values, [name]: e.target.value })} />
              )}
            </label>
          ))}
        </div>
      ) : <p className="text-xs text-muted">This tool takes no arguments.</p>}

      <div className="flex flex-wrap items-center gap-2">
        {!tool.mutating && <Button size="sm" disabled={run.isPending} onClick={() => run.mutate('read')}>{run.isPending ? 'Running…' : 'Run test'}</Button>}
        {tool.mutating && tool.preview && <Button size="sm" disabled={run.isPending} onClick={() => run.mutate('check')}>Check with {tool.preview}</Button>}
        {tool.mutating && (canWrite
          ? <Button size="sm" variant="secondary" disabled={run.isPending} onClick={() => run.mutate('preview')}><PencilLine size={12} aria-hidden /> Write for real…</Button>
          : <span className="text-xs text-muted">Writing for real needs an owner or manager.</span>)}
        {tool.mutating && <span className="text-xs text-warning">Writes change real POS data.</span>}
      </div>

      {pending?.confirm_token && (
        <div className="rounded-md border border-warning/40 bg-warning/10 p-2 space-y-2 text-xs" role="alert">
          <p>This calls <span className="font-mono">{tool.name}</span> for real and changes this store&apos;s POS data.</p>
          {!!pending.warnings?.length && <ul className="list-disc pl-4">{pending.warnings.map((w) => <li key={w}>{w}</li>)}</ul>}
          {pending.requires_confirm_text && (
            <label className="block space-y-1">
              <span>Type <span className="font-mono">{pending.requires_confirm_text}</span> to confirm</span>
              <Input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} />
            </label>
          )}
          <div className="flex gap-2">
            <Button size="sm" variant="danger" disabled={run.isPending || (!!pending.requires_confirm_text && confirmText !== pending.requires_confirm_text)}
              onClick={() => run.mutate('commit')}>Yes, write to the POS</Button>
            <Button size="sm" variant="ghost" onClick={() => setPending(null)}>Cancel</Button>
          </div>
        </div>
      )}

      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      {last && (
        <div className="space-y-2" aria-live="polite">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-medium">{last.title}</span>
            <Badge tone={last.result.ok === false ? 'red' : 'green'}>{last.result.ok === false ? 'failed' : 'ok'}</Badge>
            {last.result.duration_ms != null && <span className="text-muted">{duration(last.result.duration_ms)}</span>}
          </div>
          <ToolCallDetail args={last.args} steps={last.result.steps} message={last.result.message}
            data={last.result.data} error={last.result.error} ok={last.result.ok} />
        </div>
      )}
    </div>
  );
}
