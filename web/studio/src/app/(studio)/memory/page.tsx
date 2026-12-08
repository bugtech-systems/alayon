'use client';
// Memory: what the agent knows about this store, in four kinds that each do one job.
// Procedures say how to do something (steps and tools), knowledge holds verified facts,
// examples show the tone and wording of a good reply, phrasings teach intent detection.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can } from '@/lib/auth/roles';
import { memory } from '@/lib/api/memory';
import { Page, PageHeader } from '@/components/layout/Page';
import { Badge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { Tabs } from '@/components/ui/Tabs';
import { ProceduresTab } from '@/components/memory/ProceduresTab';
import { KnowledgeTab } from '@/components/memory/KnowledgeTab';
import { ExamplesTab } from '@/components/memory/ExamplesTab';
import { PhrasingsTab } from '@/components/memory/PhrasingsTab';
import { RetrievalPreview } from '@/components/memory/RetrievalPreview';

type Kind = 'procedures' | 'knowledge' | 'examples' | 'phrasings';
// The summary names each memory type in the singular, as ai_training.memory_type stores it.
const SUMMARY_TYPE: Record<Kind, string> = { procedures: 'procedure', knowledge: 'knowledge', examples: 'example', phrasings: 'phrasing' };

const KINDS: Array<{ key: Kind; label: string; what: string }> = [
  { key: 'procedures', label: 'Procedures', what: 'Steps and POS tools for an intent' },
  { key: 'knowledge', label: 'Knowledge', what: 'Verified facts and policies' },
  { key: 'examples', label: 'Examples', what: 'Replies to copy for tone and template' },
  { key: 'phrasings', label: 'Phrasings', what: 'How customers say each intent' },
];

export default function MemoryPage() {
  const { session } = useAuth();
  const role = session?.user.role;
  const canEdit = can(role, 'memory.edit');
  const canActivate = can(role, 'review.approve');
  const [tab, setTab] = useState<Kind>('procedures');
  const summary = useQuery({ queryKey: ['memory', 'summary'], queryFn: memory.summary });

  const countFor = (k: Kind) => {
    if (!summary.data) return null;
    if (k === 'procedures') return Object.values(summary.data.procedures).reduce((a, b) => a + b, 0);
    return summary.data.types.find((t) => t.type === SUMMARY_TYPE[k])?.total ?? 0;
  };
  const reviewFor = (k: Kind) => summary.data?.types.find((t) => t.type === SUMMARY_TYPE[k])?.needs_review ?? 0;

  return (
    <Page>
      <PageHeader title="Memory"
        description="What the agent knows about this store. Prices, balances and stock are never stored here: the agent reads them live from the POS." />
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
        {KINDS.map((k) => (
          <button key={k.key} type="button" onClick={() => setTab(k.key)} className="text-left" aria-pressed={tab === k.key}>
            <Card className={tab === k.key ? 'ring-1 ring-brand-500/50' : ''}>
              <div className="p-3">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium">{k.label}</span>
                  {reviewFor(k.key) > 0 && <Badge tone="yellow">{reviewFor(k.key)} to review</Badge>}
                </div>
                <div className="text-2xl font-semibold tnum mt-1">{summary.isLoading ? '…' : countFor(k.key) ?? '–'}</div>
                <p className="text-xs text-muted mt-0.5">{k.what}</p>
              </div>
            </Card>
          </button>
        ))}
      </div>
      <RetrievalPreview />
      <Card>
        <Tabs tabs={KINDS.map(({ key, label }) => ({ key, label }))} value={tab} onChange={setTab}>
          {tab === 'procedures' && <ProceduresTab canEdit={canEdit} canActivate={canActivate} />}
          {tab === 'knowledge' && <KnowledgeTab canEdit={canEdit} />}
          {tab === 'examples' && <ExamplesTab canEdit={canEdit} />}
          {tab === 'phrasings' && <PhrasingsTab canEdit={canEdit} />}
        </Tabs>
      </Card>
    </Page>
  );
}
