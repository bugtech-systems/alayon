export const SCOPES = {
  general: 'general',
  help: 'help',
  ordering: 'order',
  order: 'order',
  water: 'water',
  catalog: 'catalog',
  logistics: 'logistics',
  account: 'account',
  subscription: 'subscription',
  support: 'support',
  refer: 'refer',
  onboarding: 'onboarding',
  galoan: 'galoan',
};

const VALID_SCOPES = new Set(Object.values(SCOPES));

function normalizeScope(value) {
  const raw = String(value || '').trim().toLowerCase();
  return VALID_SCOPES.has(raw) ? raw : null;
}

export function resolveActiveScope({ customer, sessionScope, currentIntent, requestedScope }) {
  const requested = normalizeScope(requestedScope);
  if (requested) {
    return { scope: requested, reason: 'explicit_request' };
  }
  const active = normalizeScope(sessionScope);
  if (active) {
    return { scope: active, reason: 'session_sticky' };
  }
  return { scope: SCOPES.general, reason: 'default' };
}

export function resolveEntryIntent({ customer, session, scope }) {
  if (!session?.current_intent) {
    if (scope === SCOPES.order || scope === SCOPES.water) {
      return { intent: 'order_place', reason: 'entry_ordering' };
    }
    if (scope === SCOPES.account && customer) return { intent: 'account_check', reason: 'entry_account' };
    if (scope === SCOPES.subscription) return { intent: 'subscribe_optin', reason: 'entry_subscription' };
    return { intent: 'help_menu', reason: 'entry_default' };
  }
  return null;
}
