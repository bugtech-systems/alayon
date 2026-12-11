'use client';
// Export the Store's Intents to a file, or import a file: a preview first, then the import.
// Imported Intents arrive as drafts, so nothing reaches customers until someone makes it live.
import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Download, Upload } from 'lucide-react';
import { intentsApi, type IntentImportResult } from '@/lib/api/studio';
import { ApiError } from '@/lib/api/client';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Sheet } from '@/components/ui/Sheet';

export function IntentBundleActions({ canImport }: { canImport: boolean }) {
  const qc = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const [bundle, setBundle] = useState<unknown>(null);
  const [fileName, setFileName] = useState('');
  const [preview, setPreview] = useState<IntentImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const exporter = useMutation({
    mutationFn: () => intentsApi.exportBundle(),
    onSuccess: (data) => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `intents-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
    },
  });

  const check = useMutation({
    mutationFn: (b: unknown) => intentsApi.importBundle(b, true),
    onSuccess: (r) => { setPreview(r); setError(null); },
    onError: (e) => { setPreview(null); setError(e instanceof ApiError ? e.message : 'Could not read the file'); },
  });

  const run = useMutation({
    mutationFn: () => intentsApi.importBundle(bundle, false),
    onSuccess: (r) => {
      setDone(`${r.created} Intent${r.created === 1 ? '' : 's'} imported as drafts.`);
      setPreview(r);
      qc.invalidateQueries({ queryKey: ['intent-catalog'] });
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
  const creating = preview?.intents.filter((i) => i.action === 'create').length ?? 0;
  const open = Boolean(fileName);

  return (
    <>
      <Button size="sm" variant="ghost" title="Export intents to a file" disabled={exporter.isPending} onClick={() => exporter.mutate()}>
        <Download size={13} /><span className="hidden xl:inline">Export</span>
      </Button>
      {canImport && (
        <>
          <Button size="sm" variant="ghost" title="Import intents from a file" onClick={() => fileInput.current?.click()}>
            <Upload size={13} /><span className="hidden xl:inline">Import</span>
          </Button>
          <input ref={fileInput} type="file" accept="application/json,.json" className="hidden" aria-label="Intent file"
            onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ''; }} />
        </>
      )}
      <Sheet open={open} onClose={close} title="Import intents" description={fileName}
        footer={(
          <div className="flex items-center gap-2 justify-end">
            <Button size="sm" variant="ghost" onClick={close}>{done ? 'Close' : 'Cancel'}</Button>
            {!done && (
              <Button size="sm" disabled={!preview || creating === 0 || run.isPending} onClick={() => run.mutate()}>
                {run.isPending ? 'Importing…' : `Import ${creating} as draft${creating === 1 ? '' : 's'}`}
              </Button>
            )}
          </div>
        )}>
        <div className="space-y-3 text-sm">
          {check.isPending && <p className="text-muted">Checking the file…</p>}
          {error && <p role="alert" className="text-danger">{error}</p>}
          {done && <p role="status" className="text-success">{done} Make each one live from its editor when it is ready.</p>}
          {preview && !done && (
            <p className="text-xs text-muted">Nothing is saved yet. Intents marked Skip have a problem; the rest arrive as drafts, which only the Playground and Simulate may use.</p>
          )}
          {preview && (
            <ul className="divide-y divide-border/60 rounded-lg border border-border">
              {preview.intents.map((i) => (
                <li key={i.name} className="px-3 py-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs">{i.name || '(no name)'}</span>
                    <Badge tone={i.action === 'create' ? 'green' : 'red'} className="ml-auto">{i.action === 'create' ? (done ? 'Imported' : 'Import') : 'Skip'}</Badge>
                  </div>
                  {i.problems.map((p) => <p key={p} className="text-[11px] text-danger mt-0.5">{p}</p>)}
                  {i.warnings.map((w) => <p key={w} className="text-[11px] text-warning mt-0.5">{w}</p>)}
                </li>
              ))}
            </ul>
          )}
        </div>
      </Sheet>
    </>
  );
}
