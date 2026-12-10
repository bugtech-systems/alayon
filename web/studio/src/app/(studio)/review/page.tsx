'use client';
// Review: the work queue that trains the agent (docs/studio-v2-design.md §7).
//   Inbox     one list of everything waiting: Training proposals (an intent, its typed
//             procedure and answer template), unplaced messages, held replies, trainer picks
//             and ratings. Filter by source and status; the right pane works the item:
//             Customize → Learned as → Approve (owners, managers) or Reject.
//   Sessions  open a conversation, remove turns from learning or put them back, and
//             Propose from the turns you pick.
//   Simulate  replay a conversation or typed messages in each AI mode and see which turns
//             now go differently (/review?tab=simulate&session=<id> preselects one).
// Older links still work: ?tab=proposals|held|suggestions|rated open the Inbox filtered.
import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '@/lib/auth/AuthProvider';
import { can } from '@/lib/auth/roles';
import { review, type InboxSource } from '@/lib/api/review';
import { InboxTab } from '@/components/review/InboxTab';
import { SessionsTab } from '@/components/review/SessionsTab';
import { SimulateTab } from '@/components/review/SimulateTab';
import { Page, PageHeader } from '@/components/layout/Page';
import { Badge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { Tabs } from '@/components/ui/Tabs';

type Tab = 'inbox' | 'sessions' | 'simulate';
const LEGACY: Record<string, InboxSource | ''> = { proposals: '', held: 'held', suggestions: 'pick', rated: 'rating' };

export default function ReviewPage() {
  return <Suspense><Review /></Suspense>;
}

function Review() {
  const { session } = useAuth();
  const role = session?.user.role;
  const params = useSearchParams();
  const asked = params.get('tab') ?? '';
  const [tab, setTab] = useState<Tab>(() => (asked === 'sessions' || asked === 'simulate' ? asked : 'inbox'));
  const [source, setSource] = useState<InboxSource | ''>(() => (params.get('source') as InboxSource | null) ?? LEGACY[asked] ?? '');
  const [focus, setFocus] = useState<string | null>(null);
  const [inboxKey, setInboxKey] = useState(0);
  const open = useQuery({ queryKey: ['review-inbox', '', 'open'], queryFn: ({ signal }) => review.inbox('', 'open', signal) });
  const waiting = open.data?.items.length;

  return (
    <Page>
      <PageHeader title="Review" description="Teach the agent from real conversations: work the inbox, remove noise from learning, propose and approve changes, and simulate them before they go live." />
      <Card>
        <Tabs<Tab> value={tab} onChange={setTab} tabs={[
          { key: 'inbox', label: 'Inbox', badge: waiting ? <Badge tone="yellow" className="ml-1">{waiting}</Badge> : undefined },
          { key: 'sessions', label: 'Sessions' },
          { key: 'simulate', label: 'Simulate' },
        ]}>
          {tab === 'inbox' && (
            <InboxTab key={inboxKey} initialSource={source} focus={focus} canWork={can(role, 'review.work')}
              canApprove={can(role, 'review.approve')} canSaveMemory={can(role, 'memory.edit')} />
          )}
          {tab === 'sessions' && (
            <SessionsTab canWork={can(role, 'review.work')} initialSession={params.get('session') ?? ''}
              onProposed={(id) => { setSource('training'); setFocus(`proposal:${id}`); setInboxKey((k) => k + 1); setTab('inbox'); }} />
          )}
          {tab === 'simulate' && <SimulateTab canRun={can(role, 'review.work')} initialSession={params.get('session') ?? ''} />}
        </Tabs>
      </Card>
    </Page>
  );
}
