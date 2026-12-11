'use client';
// Export the Store's tools to a file (every tool as its definition, never a secret), or import a
// file: a preview of what happens to each tool first, then the import.
import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Download, Upload } from 'lucide-react';
import { toolsApi, type ToolImportResult } from '@/lib/api/studio';
import { ApiError } from '@/lib/api/client';
import { Badge, type BadgeTone } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Sheet } from '@/components/ui/Sheet';

const ACTION: Record<ToolImportResult['tools'][number]['action'], { label: string; done: string; tone: BadgeTone }> = {
  create: { label: 'New tool', done: 'Added', tone: 'green' },
  replace: { label: 'Replaces yours', done: 'Replaced', tone: 'yellow' },
  edit_default: { label: 'Your copy of a default', done: 'Saved as your copy', tone: 'purple' },
  same: { label: 'Already the same', done: 'Unchanged', tone: 'slate' },
  skip: { label: 'Skip', done: 'Skipped', tone: 'red' },
};

export function ToolBundleActions({ canImport, names = [] }: { canImport: boolean; names?: string[] }) {
  const qc = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const [bundle, setBundle] = useState<unknown>(null);
  const [fileName, setFileName] = useState('');
  const [preview, setPreview] = useState<ToolImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const exporter = useMutation({
    mutationFn: () => toolsApi.exportBundle(names),
    onSuccess: (data) => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `tools-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    },
  });
  const check = useMutation({
    mutationFn: (b: unknown) => toolsApi.importBundle(b, true),
    onSuccess: (r) => { setPreview(r); setError(r.ok ? null : r.error ?? 'Could not read the file'); },
    onError: (e) => { setPreview(null); setError(e instanceof ApiError ? e.message : 'Could not read the file'); },
  });
  const run = useMutation({
    mutationFn: () => toolsApi.importBundle(bundle, false),
    onSuccess: (r) => {
      setDone(`${r.written} tool${r.written === 1 ? '' : 's'} saved.`);
      setPreview(r);
      for (const k of ['custom-tools', 'default-tools', 'tool-specs', 'tools']) qc.invalidateQueries({ queryKey: [k] });
    },
    onError: (e) => setError(e instanceof ApiError ? e.message : 'The import failed'),
  });

  const pick = async (file: File | undefined) => {
    if (!file) return;
    setFileName(file.name); setDone(null); setError(null); setPreview(null);
    try {
      const parsed = JSON.parse(await file.text());
      setBundle(parsed);
      check.mutate(parsed);
    } catch {
      setBundle(null);
      setError('That file is not JSON.');
    }
  };
  const close = () => { setBundle(null); setPreview(null); setError(null); setDone(null); setFileName(''); };
  const writing = preview?.tools.filter((t) => ['create', 'replace', 'edit_default'].includes(t.action)).length ?? 0;

  return (
    <>
      <Button size="sm" variant="ghost" title="Export tools to a file" disabled={exporter.isPending} onClick={() => exporter.mutate()}>
        <Download size={13} /> Export
      </Button>
      {canImport && (
        <>
          <Button size="sm" variant="ghost" title="Import tools from a file" onClick={() => fileInput.current?.click()}>
            <Upload size={13} /> Import
          </Button>
          <input ref={fileInput} type="file" accept="application/json,.json" className="hidden" aria-label="Tool file"
            onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ''; }} />
        </>
      )}
      <Sheet open={Boolean(fileName)} onClose={close} title="Import tools" description={fileName}
        footer={(
          <div className="flex items-center gap-2 justify-end">
            <Button size="sm" variant="ghost" onClick={close}>{done ? 'Close' : 'Cancel'}</Button>
            {!done && (
              <Button size="sm" disabled={!preview?.ok || writing === 0 || run.isPending} onClick={() => run.mutate()}>
                {run.isPending ? 'Importing…' : `Import ${writing} tool${writing === 1 ? '' : 's'}`}
              </Button>
            )}
          </div>
        )}>
        <div className="space-y-3 text-sm">
          {check.isPending && <p className="text-muted">Checking the file…</p>}
          {error && <p role="alert" className="text-danger">{error}</p>}
          {done && <p role="status" className="text-success">{done} An intent must list a tool before the agent calls it.</p>}
          {preview?.ok && !done && (
            <p className="text-xs text-muted">Nothing is saved yet. A default tool in the file is saved as this store&apos;s copy of it (Reset brings the shipped one back). Secrets never travel in a file.</p>
          )}
          {preview && preview.tools.length > 0 && (
            <ul className="divide-y divide-border/60 rounded-lg border border-border">
              {preview.tools.map((t, i) => (
                <li key={`${t.name}-${i}`} className="px-3 py-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs">{t.name || '(no name)'}</span>
                    {t.kind && <Badge>{t.kind}</Badge>}
                    {t.effect === 'write' && <Badge tone="yellow">writes</Badge>}
                    <Badge tone={ACTION[t.action].tone} className="ml-auto">{done ? ACTION[t.action].done : ACTION[t.action].label}</Badge>
                  </div>
                  {t.problems.map((p) => <p key={p} className="text-[11px] text-danger mt-0.5">{p}</p>)}
                  {(t.warnings ?? []).map((w) => <p key={w} className="text-[11px] text-warning mt-0.5">{w}</p>)}
                </li>
              ))}
            </ul>
          )}
        </div>
      </Sheet>
    </>
  );
}
