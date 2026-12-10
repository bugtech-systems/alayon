'use client';
// Install a base model from Ollama onto the store's AI server (Settings, AI server).
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { api } from '@/lib/api/client';
import { Button } from '@/components/ui/Button';
import { Card, CardBody, CardTitle } from '@/components/ui/Card';
import { Input } from '@/components/ui/Input';
import { FormStatus } from '@/components/ui/State';

export function InstallModel({ installed }: { installed: string[] }) {
  const [name, setName] = useState('');
  const client = useQueryClient();
  const pull = useMutation({
    mutationFn: async (tag: string) => {
      const result = await api<string | { status: string; message?: string }>('/models/ollama/pull', { method: 'POST', body: { name: tag } });
      const final = typeof result === 'string' ? JSON.parse(result.trim().split('\n').at(-1) ?? '{}') : result;
      if (final.status !== 'success') throw new Error(final.message || 'Ollama did not confirm that the model was installed.');
    },
    onSuccess: () => { setName(''); return client.invalidateQueries({ queryKey: ['model-roles'] }); },
  });
  return (
    <Card>
      <CardTitle title="Install from Ollama" sub="Downloads a base model onto the AI server. Large models take several minutes." />
      <CardBody className="space-y-3">
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim() && !pull.isPending) pull.mutate(name.trim()); }}>
          <Input aria-label="Ollama model tag" placeholder="e.g. qwen2.5:3b" value={name} required maxLength={120} disabled={pull.isPending} onChange={(e) => setName(e.target.value)} />
          <Button type="submit" disabled={pull.isPending || !name.trim()}><Download size={14} /> {pull.isPending ? 'Installing…' : 'Install'}</Button>
        </form>
        <FormStatus error={pull.error} ok={pull.isSuccess ? 'Model installed. Pick it for a role in Models and tools.' : null} />
        <details className="text-sm">
          <summary className="cursor-pointer text-muted">Installed on the server ({installed.length})</summary>
          <ul className="mt-2 space-y-1 font-mono text-xs">{installed.map((tag) => <li key={tag}>{tag}</li>)}</ul>
        </details>
      </CardBody>
    </Card>
  );
}
