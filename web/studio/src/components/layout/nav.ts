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
      { href: '/chat', label: 'Chat', icon: MessagesSquare, hint: 'Talk to the agent as a customer and rate replies', needs: 'chat.view' },
      { href: '/playground', label: 'Playground', icon: FlaskConical, hint: 'AI mode, pipeline, logs and session context', needs: 'chat.playground' },
    ],
  },
  {
    label: 'Train',
    items: [
      { href: '/memory', label: 'Memory', icon: BookOpenText, hint: 'Procedures, knowledge and examples', needs: 'memory.edit' },
      { href: '/intents', label: 'Intents', icon: BrainCircuit, hint: 'Intent catalog and versions', needs: 'intents.edit' },
      { href: '/review', label: 'Review', icon: Inbox, hint: 'Proposals, held replies and rated turns', needs: 'review.work' },
      { href: '/scenarios', label: 'Scenarios', icon: PlayCircle, hint: 'End-to-end runs against the POS', needs: 'scenarios.run' },
    ],
  },
  {
    label: 'Insight',
    items: [
      { href: '/reports', label: 'Reports', icon: ChartNoAxesCombined, hint: 'Agent loop, coverage and feedback', needs: 'reports.view' },
    ],
  },
  {
    label: 'Business',
    items: [
      { href: '/stores', label: 'Stores', icon: StoreIcon, hint: 'Every store in the business', needs: 'stores.manage' },
      { href: '/models', label: 'Models and tools', icon: Boxes, hint: 'Model registry and POS tools', needs: 'system.manage' },
      { href: '/settings', label: 'Settings', icon: Settings2, hint: 'Agent settings and Train Mode', needs: 'system.manage' },
    ],
  },
];

export const ALL_NAV_ITEMS = NAV_GROUPS.flatMap((g) => g.items);
