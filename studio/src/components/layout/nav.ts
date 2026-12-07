import type { ComponentType } from 'react';
import {
  BookOpenText, Boxes, BrainCircuit, ChartNoAxesCombined, FlaskConical, Inbox,
  MessagesSquare, PlayCircle, Settings2, Store as StoreIcon,
} from 'lucide-react';
import type { Capability } from '@/lib/auth/roles';

export type NavItem = {
  href: string;
  label: string;
  icon: ComponentType<{ size?: number | string; className?: string }>;
  hint: string;
  /** The capability a role needs to see this item. */
  needs: Capability;
  /** Plan phase that builds the screen (shown until it ships). */
  phase?: number;
};

export type NavGroup = { label: string; items: NavItem[] };

export const NAV_GROUPS: NavGroup[] = [
  {
    label: 'Chat',
    items: [
      { href: '/client-chat', label: 'Client Chat', icon: MessagesSquare, hint: 'Talk to the agent and rate replies', needs: 'chat.client', phase: 1 },
      { href: '/playground', label: 'Playground', icon: FlaskConical, hint: 'Modes, pipeline, logs and session context', needs: 'chat.playground', phase: 1 },
    ],
  },
  {
    label: 'Train',
    items: [
      { href: '/memory', label: 'Memory', icon: BookOpenText, hint: 'Procedures, knowledge and examples', needs: 'memory.edit', phase: 2 },
      { href: '/intents', label: 'Intents', icon: BrainCircuit, hint: 'Intent catalog and versions', needs: 'intents.edit', phase: 3 },
      { href: '/review', label: 'Review', icon: Inbox, hint: 'Proposals, held replies and rated turns', needs: 'review.work', phase: 4 },
      { href: '/scenarios', label: 'Scenarios', icon: PlayCircle, hint: 'End-to-end runs against the POS', needs: 'scenarios.run', phase: 4 },
    ],
  },
  {
    label: 'Insight',
    items: [
      { href: '/reports', label: 'Reports', icon: ChartNoAxesCombined, hint: 'Agent loop, coverage and feedback', needs: 'reports.view', phase: 4 },
    ],
  },
  {
    label: 'Business',
    items: [
      { href: '/stores', label: 'Stores', icon: StoreIcon, hint: 'Every store in the business', needs: 'stores.manage', phase: 5 },
      { href: '/models', label: 'Models and tools', icon: Boxes, hint: 'Model registry and POS tools', needs: 'system.manage', phase: 6 },
      { href: '/settings', label: 'Settings', icon: Settings2, hint: 'Agent settings and Train Mode', needs: 'system.manage', phase: 6 },
    ],
  },
];

export const ALL_NAV_ITEMS = NAV_GROUPS.flatMap((g) => g.items);
