// Builds the studio's starting state from the Alayon seed catalogs
// (api/data) plus a few sample knowledge rows.

import { procedureFromIntent } from './memory.js';
import { detectDialect, uid } from './text.js';

const TEMPLATES = {
  product_information: "Today's refill prices:\n{{summary}}",
  order_start: 'Here is your quote: {{summary}}.',
  order_create: '{{summary}}. We will text you when it is on the way.',
  order_cancel: '{{summary}}. Nothing will be delivered or charged.',
  order_status: '{{summary}}.',
  order_history: 'Your recent orders:\n{{summary}}',
  next_delivery: '{{summary}}.',
  account_outstanding: 'Account check: {{summary}}.',
  account_summary: 'Account summary: {{summary}}.',
  account_container_status: '{{summary}}.',
  galoan_status: '{{summary}}.',
  account_water_profile: '{{summary}}.',
  referral_status: 'Your referrals:\n{{summary}}',
  referral_start: '{{knowledge}}',
  subscription_start: 'Subscription terms: {{summary}}',
  subscription_terms: 'Thanks {{first_name}}. Terms: {{summary}}',
  subscription_confirm: '{{summary}}. Welcome to Alayon deliveries!',
  subscription_status: '{{summary}}.',
  subscription_opt_out: '{{summary}}. Text SUBSCRIBE any time to start again.',
  payment_methods: '{{knowledge}}',
  alayon_help: '{{knowledge}}',
  alayon_general_assistant: '{{knowledge}}',
  alayon_fallback: "I'm not sure I can help with that here. I can show prices, take an order, check your balance or gallons, or connect you to staff.",
  human_handoff: 'I have asked a staff member to reply to you here. They usually answer within 15 minutes during store hours.',
};

const EXTRA_INTENTS = [
  { name: 'payment_methods', scope: 'payments', description: 'Customer asks how to pay or whether GCash, Maya or cash on delivery is accepted.', threshold: 0.55, flow: 'open', tool: null, confirm: false, slots: [], next: ['order_start', 'account_outstanding'] },
  { name: 'human_handoff', scope: 'general', description: 'Customer wants to talk to a person, staff, or the owner, or has a complaint.', threshold: 0.6, flow: 'open', tool: null, confirm: false, slots: [], next: ['alayon_help'] },
];

const KNOWLEDGE = [
  { title: 'Payment methods', scope: 'payments', tags: ['gcash', 'maya', 'cash', 'payment'], text: 'You can pay cash on delivery, or send GCash or Maya to the store number. Please text the reference number after paying.' },
  { title: 'Delivery hours', scope: 'orders', tags: ['deliver', 'schedule', 'when', 'tomorrow'], text: 'Deliveries run 8 AM to 6 PM, Monday to Saturday. Orders after 4 PM go out the next morning.' },
  { title: 'What the assistant can do', scope: 'general', tags: ['help', 'what', 'assistant'], text: 'I can show refill prices, take and track delivery orders, cancel queued orders, check your balance and borrowed gallons, and manage your subscription.' },
  { title: 'Container deposits', scope: 'containers', tags: ['deposit', 'galon', 'borrowed', 'return'], text: 'A ₱150 deposit applies to each store gallon you keep. It is refunded when the gallon is returned in good condition.' },
  { title: 'Referral rewards', scope: 'referral', tags: ['referral', 'refer', 'friend', 'reward'], text: 'Refer a friend by texting REFER and their number. When they complete a first order, you get one free round refill.' },
  { title: 'Water quality', scope: 'catalog', tags: ['clean', 'safe', 'purified', 'quality', 'alkaline'], text: 'All water goes through sediment and carbon filters, reverse osmosis and UV. The station is tested monthly by the city health office.' },
  { title: 'Price source rule', scope: 'catalog', tags: ['price', 'policy'], text: 'Prices are always read from the POS price list. Never quote a remembered price.' },
];

export function buildState({ intents = [], rag = [], scenarios = [] } = {}) {
  const defs = [...intents.map(mapIntent), ...EXTRA_INTENTS.filter((x) => !intents.find((i) => i.name === x.name))].map((d) => ({
    ...d,
    template: TEMPLATES[d.name] || d.template || (d.tool ? '{{summary}}' : '{{knowledge}}'),
  }));
  for (const d of defs) {
    if (d.name === 'order_start') d.autoNext = 'order_create';
    if (d.name === 'order_create') d.quoteTool = 'water.order.quote';
    if (d.name === 'order_cancel') d.quoteTool = 'water.order.status';
    if (d.name === 'subscription_start') d.autoNext = 'subscription_terms';
    if (d.name === 'subscription_terms') d.autoNext = 'subscription_confirm';
    if (['alayon_help', 'payment_methods', 'alayon_general_assistant', 'referral_start'].includes(d.name)) d.useKnowledge = true;
  }
  const examples = rag.filter((r) => r.user_text && r.is_active !== false).map((r) => ({
    id: uid('ex'), intent: r.intent, user: r.user_text, response: r.response_text || null,
    prev: r.metadata?.prev_intent || r.transitions?.prev || null, dialect: r.dialect && r.dialect !== 'english' ? r.dialect : detectDialect(r.user_text),
    weight: Number(r.quality) || 1, good: 0, bad: 0, uses: 0, source: 'seed', updatedAt: Date.now(),
  }));
  // Deduplicate identical phrasing for the same intent.
  const seen = new Set();
  const uniq = examples.filter((e) => { const k = `${e.intent}|${e.user.toLowerCase()}`; if (seen.has(k)) return false; seen.add(k); return true; });
  // Extra seed phrasings so every intent has at least a couple of examples.
  const extra = {
    galoan_status: ['Pila na ang akong galoan?', 'How many gallons did I borrow under Galoan?'],
    account_water_profile: ['Ano ang usual delivery day ko?', 'Show my water profile'],
    referral_start: ['Paano mag-refer ng kaibigan?', 'How do I refer a friend?'],
    referral_status: ['May reward na ba ako sa referral?', 'Check my referrals'],
    subscription_terms: ['Ano po ang terms ng subscription?'],
    subscription_confirm: ['Agree po ako sa terms, subscribe na'],
    human_handoff: ['Pwede po makausap ang staff?', 'I want to talk to a person', 'May reklamo po ako'],
    alayon_general_assistant: ['Ano ang Alayon Water?', 'Who are you?'],
    product_information: ['Magkano po ang refill ng slim?', 'How much is a round refill?', 'Price list po', 'May alkaline po ba kayo?'],
    account_outstanding: ['Do I still have an unpaid balance?', 'May utang pa ba ako?'],
  };
  for (const [intent, lines] of Object.entries(extra)) for (const user of lines) {
    if (!seen.has(`${intent}|${user.toLowerCase()}`)) uniq.push({ id: uid('ex'), intent, user, response: null, prev: null, dialect: detectDialect(user), weight: 1, good: 0, bad: 0, uses: 0, source: 'seed', updatedAt: Date.now() });
  }
  return {
    version: 1,
    seededAt: Date.now(),
    settings: { strictThreshold: 0.5, openThreshold: 0.3, exploration: 0.5, fallbackIntent: 'alayon_fallback', streamMs: 160 },
    intents: defs,
    memory: {
      procedures: defs.map((d) => procedureFromIntent(d)),
      knowledge: KNOWLEDGE.map((k) => ({ id: uid('kn'), ...k, weight: 1, good: 0, bad: 0, uses: 0, source: 'seed', updatedAt: Date.now() })),
      examples: uniq,
    },
    scenarios: scenarios.map(mapScenario),
    sessions: [],
    feedback: [],
    proposals: [],
  };
}

function mapIntent(i) {
  return {
    name: i.name, scope: i.scope, description: i.description, threshold: Number(i.confidence_threshold) || 0.6,
    flow: i.flow_mode || 'open', tool: i.tool_name || null, confirm: !!(i.confirmation_required || i.metadata?.needs_confirmation),
    terminal: !!i.is_terminal, next: i.next_intents || [], active: i.is_active !== false, priority: i.priority || 50,
    slots: (i.slot_schema || []).map((s) => ({ name: s.name, type: s.type, label: s.label, prompt: s.prompt, required: !!s.required, regex: s.regex || null, options: s.options || s.enum || null, example: s.example || '' })),
    systemPrompt: i.system_prompt || '',
  };
}

const GOAL_FOR = { inquiry: 'prices', pos_order: 'order', online_order: 'track', safety: 'safe' };

function mapScenario(s) {
  const soft = s.turns.map((t) => t.soft?.intent).find(Boolean);
  const first = Array.isArray(soft) ? soft[0] : soft;
  let goal = GOAL_FOR[s.category] || 'prices';
  if (/balance|outstanding|summary/.test(first || '')) goal = 'balance';
  else if (/container/.test(first || '')) goal = 'containers';
  else if (first === 'payment_methods') goal = 'payment';
  else if (/next_delivery|order_status/.test(first || '')) goal = 'track';
  if (/cancel/.test(s.id)) goal = 'cancel';
  if (/declined/.test(s.id)) goal = 'decline';
  return { id: s.id, title: s.title, category: s.category, description: s.description, goal, turns: s.turns.map((t) => t.user), persona: s.customer?.pick === 'with_phone' ? 'regular' : 'new' };
}
