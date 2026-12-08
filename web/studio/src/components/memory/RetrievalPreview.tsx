'use client';

import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { api } from '@/lib/api/client';
import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';

type Hit = {
  id: string;
  intent: string | null;
  kind: string;
  score: number | null;
  context_text: string | null;
  user_text: string | null;
  response_text: string | null;
};

export function RetrievalPreview() {
  const [prompt, setPrompt] = useState('');
  const probe = useMutation({
    mutationFn: (text: string) => api<{ hits: Hit[] }>('/rag/search', {
      method: 'POST',
      body: { user_text: text, k: 8 },
    }),
  });

  return <Card className="mb-4 space-y-3 p-4">
    <h2 className="font-semibold">Preview retrieval</h2>
    <p className="text-sm text-muted">Search the store’s memory index with a sample prompt. No chat or POS tools are run.</p>
    <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
      event.preventDefault();
      if (prompt.trim() && !probe.isPending) probe.mutate(prompt.trim());
    }}>
      <label className="min-w-48 flex-1 text-sm">Sample prompt
        <input className="mt-1 w-full rounded border border-border bg-transparent p-2" required maxLength={1000}
          value={prompt} onChange={(event) => setPrompt(event.target.value)} />
      </label>
      <Button type="submit" disabled={!prompt.trim() || probe.isPending}>{probe.isPending ? 'Searching…' : 'Search memory'}</Button>
    </form>
    {probe.error && <p role="alert" className="text-sm text-danger">{probe.error.message}</p>}
    {probe.isSuccess && <div className="space-y-2">
      <p role="status" className="text-sm text-muted">{probe.data.hits.length} matches for “{probe.variables}”</p>
      <ol className="divide-y divide-border">{probe.data.hits.map((hit) => (
        <li key={hit.id} className="space-y-1 py-2 text-sm">
          <p className="font-medium">{hit.kind} · {hit.intent || 'General'}{hit.score == null ? '' : ` · Similarity ${hit.score.toFixed(2)}`}</p>
          <p className="whitespace-pre-wrap break-words">{hit.context_text || hit.user_text || hit.response_text}</p>
          {hit.user_text && hit.response_text && hit.response_text !== hit.context_text && (
            <p className="whitespace-pre-wrap break-words text-muted">{hit.response_text}</p>
          )}
        </li>
      ))}</ol>
    </div>}
  </Card>;
}
