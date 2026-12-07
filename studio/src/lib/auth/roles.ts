// Who may open which Studio screen. The API enforces the same rules on every
// request; this only hides what a role cannot use.
import type { StudioRole } from '@/lib/api/schemas';

/**
 * POS role → Studio role (api/src/routes/auth.js POS_ROLE_MAP):
 * OWNER → owner, ADMIN → manager, CASHIER / DISPATCHER → cashier ("Staff").
 * Staff test the agent in Chat and the Playground but do not change what it knows.
 * Customers (signing in later) get Chat only.
 */
export const ROLE_LABEL: Record<StudioRole, string> = {
  owner: 'Owner',
  manager: 'Manager',
  trainer: 'Trainer',
  cashier: 'Staff',
};

export type Capability =
  | 'chat.view'        // Chat: plain chat, rate replies up or down
  | 'chat.playground'  // Playground: AI mode, pipeline, logs, session context, full feedback
  | 'session.edit'     // Edit session state (slots, intents) in the Playground
  | 'models.override'  // Pick models per role for a Playground turn
  | 'memory.edit'      // Procedures, knowledge, examples
  | 'intents.edit'
  | 'review.work'      // Work the review queue (not approve)
  | 'review.approve'   // Approve proposals, roll back, activate procedures
  | 'reports.view'
  | 'scenarios.run'
  | 'stores.manage'    // Business view, provision, copy behaviour between stores
  | 'system.manage';   // Models, tools, settings, Train Mode

const EDITOR: Capability[] = [
  'chat.view', 'chat.playground', 'session.edit', 'memory.edit', 'intents.edit', 'review.work', 'reports.view', 'scenarios.run',
];

export const CAPABILITIES: Record<StudioRole, ReadonlySet<Capability>> = {
  owner: new Set<Capability>([...EDITOR, 'review.approve', 'stores.manage', 'system.manage', 'models.override']),
  manager: new Set<Capability>([...EDITOR, 'review.approve', 'stores.manage', 'system.manage', 'models.override']),
  trainer: new Set<Capability>(EDITOR),
  cashier: new Set<Capability>(['chat.view', 'chat.playground']),
};

export function isStudioRole(role: string | null | undefined): role is StudioRole {
  return role === 'owner' || role === 'manager' || role === 'trainer' || role === 'cashier';
}

export function can(role: string | null | undefined, cap: Capability): boolean {
  return isStudioRole(role) && CAPABILITIES[role].has(cap);
}

/** Where a role lands after sign-in. */
export function homeFor(role: string | null | undefined): string {
  return can(role, 'chat.playground') ? '/playground' : '/chat';
}
