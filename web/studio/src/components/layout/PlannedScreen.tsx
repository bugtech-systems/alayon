'use client';
import { Construction } from 'lucide-react';
import { Page, PageHeader } from './Page';
import { Card } from '@/components/ui/Card';
import { Empty } from '@/components/ui/Empty';
import { ALL_NAV_ITEMS } from './nav';

/** Placeholder for a screen that a later plan phase builds. */
export function PlannedScreen({ href, contents }: { href: string; contents: string[] }) {
  const item = ALL_NAV_ITEMS.find((i) => i.href === href);
  return (
    <Page>
      <PageHeader title={item?.label ?? 'Screen'} description={item?.hint} />
      <Card>
        <Empty
          icon={<Construction size={18} />}
          title={item?.phase ? `Built in phase ${item.phase}` : 'Coming soon'}
          description="This screen is planned. It will hold:"
          action={
            <ul className="text-xs text-muted text-left list-disc pl-5 space-y-1 max-w-md">
              {contents.map((c) => <li key={c}>{c}</li>)}
            </ul>
          }
        />
      </Card>
    </Page>
  );
}
