// Starter intents.
//   GENERAL_ASSISTANT   the only intent a new store starts with; the store trains the rest
//                       (Training Mode proposals, Review) from its own conversations.
//   businessIntents()   a full set that fits one business type, for the demo stores
//                       (scripts/demo-intents.js). Every tool named here is an Alayon Studio
//                       default tool (tools/defaults.js) offered to that business type, or a
//                       platform tool (knowledge.search, handoff.human).
// Each intent: the ai_intents columns plus `phrasings` (saved as Memory › Phrasings rows).

const slot = (name, type, label, prompt, extra = {}) => ({ name, type, label, prompt, required: false, ...extra });
const req = (s) => ({ ...s, required: true });

export const GENERAL_ASSISTANT = {
  name: 'alayon_general_assistant',
  scope: 'general',
  description: 'General assistant for this store: greets the customer, answers questions about the store from what it knows, and asks what they need.',
  priority: 150,
  flow_mode: 'open',
  confidence_threshold: 0.5,
  temperature: 0.35,
  system_prompt: 'You are the store\'s assistant. Answer from the store facts and memory you are given; when you do not know, say so and offer to have staff follow up. Never invent prices, stock or order details.',
  next_intents: [],
  metadata: {
    compose_prompt: 'Answer briefly in the customer\'s language. Use only facts you were given; if something is not known, say a staff member can confirm it.',
    tool_names: ['knowledge.search', 'store_information'],
  },
  phrasings: ['Hello po', 'Hi, good morning', 'Magandang araw po', 'Ano pong serbisyo ninyo?', 'May tanong lang po ako', 'Can you help me?'],
};

/* ── Building blocks shared by the business sets ───────────────────────────── */

const orderStatus = (refExample) => ({
  name: 'order_status',
  scope: 'orders',
  description: 'Customer asks where their order is or what its status is.',
  priority: 80,
  flow_mode: 'guided',
  slot_schema: [slot('order_id', 'string', 'Order reference', 'Ano po ang order reference? (kung wala, titingnan ko ang huling order ninyo)', { example: refExample, description: 'Order reference; leave empty for the latest open order.' })],
  tool_name: 'order_status',
  tool_payload_map: { order_id: 'order_id' },
  requires_tool: true,
  next_intents: ['order_cancel', 'talk_to_staff'],
  metadata: { compose_prompt: 'Give the status exactly as the POS returned it, with the reference. If no order was found, say so.', tool_names: ['order_history'] },
  phrasings: ['Nasaan na po ang order ko?', 'Ano na po status ng order ko?', 'Where is my order?', 'Paparating na po ba?', `Status ng ${refExample}`],
});

const orderCancel = {
  name: 'order_cancel',
  scope: 'orders',
  description: 'Customer wants to cancel an order that has not been prepared or sent yet.',
  priority: 85,
  flow_mode: 'guided',
  slot_schema: [slot('order_id', 'string', 'Order reference', 'Aling order po ang ika-cancel?', { description: 'Order reference; leave empty for the latest open order.' })],
  tool_name: 'order_cancel',
  tool_payload_map: { order_id: 'order_id' },
  requires_tool: true,
  confirmation_required: true,
  next_intents: ['talk_to_staff'],
  metadata: { compose_prompt: 'Say whether the cancel went through. If the POS refused (already prepared or out for delivery), explain and offer staff.', tool_names: ['order_cancel_check'] },
  phrasings: ['Pa-cancel po ng order ko', 'Cancel my order please', 'Hindi na po tuloy yung order', 'Wag na lang po yung order ko'],
};

const accountBalance = {
  name: 'account_balance',
  scope: 'account',
  description: 'Customer asks how much they owe, their balance or their account statement.',
  priority: 70,
  flow_mode: 'guided',
  tool_name: 'customer_account',
  requires_tool: true,
  next_intents: ['payment_methods', 'talk_to_staff'],
  metadata: { compose_prompt: 'State the balance and open orders exactly as the POS returned them.', tool_names: ['customer_statement'] },
  phrasings: ['Magkano pa po ang utang ko?', 'May balance pa po ba ako?', 'What is my balance?', 'Pa-check po ng account ko'],
};

const paymentMethods = {
  name: 'payment_methods',
  scope: 'general',
  description: 'Customer asks how they can pay (cash, GCash, Maya, card) or for the store\'s payment details.',
  priority: 60,
  flow_mode: 'open',
  tool_name: 'store_information',
  requires_tool: true,
  next_intents: ['account_balance'],
  metadata: { compose_prompt: 'List the payment methods the POS returned, with account names and numbers when given.' },
  phrasings: ['Pwede po bang GCash?', 'Paano po magbayad?', 'Do you accept Maya?', 'Ano po ang GCash number ninyo?'],
};

const talkToStaff = (extra = []) => ({
  name: 'talk_to_staff',
  scope: 'support',
  description: 'Customer wants a person, has a complaint, or asks something the assistant must not answer.',
  priority: 95,
  flow_mode: 'guided',
  slot_schema: [req(slot('reason', 'string', 'Reason', 'Ano po ang concern para maipasa ko sa staff?', { description: 'One line: what the customer needs from a person.' }))],
  tool_name: 'handoff.human',
  tool_payload_map: { reason: 'reason' },
  requires_tool: true,
  confirmation_required: true,
  is_terminal: true,
  metadata: { compose_prompt: 'Tell the customer a staff member will reply here. Do not promise a time.' },
  phrasings: ['Pwede po makausap ang tao?', 'May reklamo po ako', 'I want to talk to a person', 'Staff po please', ...extra],
});

const catalog = (name, description, phrasings, compose) => ({
  name,
  scope: 'products',
  description,
  priority: 75,
  flow_mode: 'open',
  slot_schema: [slot('item', 'string', 'Item', 'Alin pong item ang hinahanap ninyo?', { description: 'Words naming the product; empty lists everything.' })],
  tool_name: 'product_informations',
  tool_payload_map: { query: 'item' },
  requires_tool: true,
  next_intents: [],
  metadata: { compose_prompt: compose || 'List the matching items with their POS prices. Never quote a price the POS did not return.' },
  phrasings,
});

/** A delivery order placed in the POS: always confirmed first; the POS sets the price. */
const order = ({ name, description, item, quantity, address = true, schedule = true, notes = null, phrasings, compose }) => {
  const slots = [
    item && slot('item', 'string', item.label, item.prompt, { example: item.example, description: item.description }),
    req(slot('quantity', 'integer', quantity.label, quantity.prompt, { min: 1, max: quantity.max || 99, example: quantity.example || '2' })),
    address && slot('address', 'string', 'Delivery address', 'Saan po namin ide-deliver? (house no., street, barangay)', { example: '12 Mabini St., Brgy. Concepcion', description: 'Leave empty to use the address on the customer account.' }),
    schedule && slot('schedule', 'string', 'Delivery day', 'Kailan po ang delivery? (ngayon / bukas / petsa)', { example: 'bukas', description: 'today, tomorrow or a date (YYYY-MM-DD).' }),
    notes && slot('notes', 'string', notes.label, notes.prompt, { description: notes.description }),
    slot('name', 'string', 'Customer name', 'Ano po ang pangalan para sa order?', { description: 'Only needed for a new customer.' }),
  ].filter(Boolean);
  // Tool argument → slot, only for the slots this order collects.
  const map = { quantity: 'quantity', item: 'item', address: 'address', schedule: 'schedule', notes: 'notes', name: 'name' };
  const has = new Set(slots.map((x) => x.name));
  return {
  name,
  scope: 'orders',
  description,
  priority: 90,
  flow_mode: 'guided',
  confidence_threshold: 0.6,
  slot_schema: slots,
  tool_name: 'order_create',
  tool_payload_map: Object.fromEntries(Object.entries(map).filter(([, v]) => has.has(v))),
  requires_tool: true,
  confirmation_required: true,
  next_intents: ['order_status', 'order_cancel', 'payment_methods'],
  metadata: {
    compose_prompt: compose || 'Use only the POS order result: reference, items, total, cash on delivery. Never say an order was placed unless the tool returned ok.',
    tool_names: ['order_quote'],
  },
  phrasings,
  };
};

/* ── Business sets ─────────────────────────────────────────────────────────── */

const SETS = {
  WATER_REFILLING: () => [
    order({
      name: 'refill_order', description: 'Customer orders water refills for delivery: how many containers, which kind, where and when.',
      item: { label: 'Container / product', prompt: 'Round o slim po ba na galon (o alkaline)?', example: 'round', description: 'round, slim, alkaline; empty for the regular refill.' },
      quantity: { label: 'Containers', prompt: 'Ilang galon po ang ipapa-refill?', example: '3' },
      phrasings: ['Pa-refill po ng 3 galon', 'Order po ng 2 round', '5 slim po bukas', 'Can I order 4 gallons?', 'Pa-deliver po ng tubig'],
    }),
    catalog('refill_prices', 'Customer asks the price of refills, containers or bottled water.',
      ['Magkano po ang refill?', 'Magkano po ang bagong galon?', 'How much is alkaline?', 'Presyo po ng slim'], null),
    {
      name: 'next_delivery', scope: 'orders', description: 'Customer asks when their next delivery or recurring refill arrives.', priority: 78, flow_mode: 'guided',
      tool_name: 'next_delivery', requires_tool: true, next_intents: ['order_status', 'refill_order'],
      metadata: { compose_prompt: 'Give the next delivery exactly as the POS returned it, or say none is scheduled.' },
      phrasings: ['Kailan po ang next delivery ko?', 'When is my next refill?', 'May delivery po ba ako bukas?'],
    },
    orderStatus('RF-20261205-0003'), orderCancel, accountBalance, paymentMethods, talkToStaff(),
  ],

  LPG_REFILLING: () => [
    order({
      name: 'lpg_order', description: 'Customer orders an LPG refill or new tank for delivery: tank size and brand, how many, where and when.',
      item: { label: 'Tank', prompt: 'Anong size at brand po ng tangke? (hal. 11kg Petron)', example: '11kg Petron', description: 'Tank size and brand words: 2.7kg, 11kg, 22kg, 50kg; Petron, Solane, Regasco.' },
      quantity: { label: 'Tanks', prompt: 'Ilang tangke po?', example: '1', max: 10 },
      phrasings: ['Pa-refill po ng LPG 11kg', 'Order po ng isang Solane', 'Need ko po ng gasul bukas', 'Can I get a 22kg tank delivered?', 'Palit tangke po'],
    }),
    catalog('lpg_prices', 'Customer asks the price of an LPG refill, a new tank, or accessories (regulator, hose).',
      ['Magkano po ang 11kg?', 'Presyo po ng Petron refill', 'How much is a new tank?', 'Magkano po regulator?']),
    {
      name: 'gas_leak_safety', scope: 'support', description: 'Customer smells gas or reports a leak: give the safety steps first, then get staff.', priority: 120, flow_mode: 'open',
      system_prompt: 'Safety first. Tell the customer: turn off the tank valve, do not switch lights or appliances on or off, no flames or cigarettes, open doors and windows, step outside. If the smell is strong, call the fire department (911). Then offer to have staff call them.',
      next_intents: ['talk_to_staff'],
      metadata: { compose_prompt: 'Lead with the safety steps as a short numbered list. Do not mention prices or orders.' },
      phrasings: ['Amoy gas po dito', 'May leak po ang tangke', 'I smell gas', 'Sumisingaw po yung LPG'],
    },
    orderStatus('LPG-20261205-0002'), orderCancel, accountBalance, paymentMethods,
    talkToStaff(['Sira po ang regulator', 'Pa-check po ng tangke']),
  ],

  RESTAURANT: () => [
    catalog('menu', 'Customer asks for the menu, what is available, or the price of a dish or drink.',
      ['Ano po ang menu ninyo?', 'May available po bang chicken?', 'Magkano po ang family meal?', 'What drinks do you have?', 'Menu po please'],
      'List the matching dishes with their POS prices, grouped simply. Mention sold-out items only if the POS says so.'),
    order({
      name: 'food_order', description: 'Customer orders food for delivery: which items, how many, where, and any requests.',
      item: { label: 'Dish', prompt: 'Ano pong order ninyo?', example: 'Chicken Inasal', description: 'Words naming the dish or drink from the menu.' },
      quantity: { label: 'Quantity', prompt: 'Ilan po?', example: '2', max: 50 },
      schedule: false,
      notes: { label: 'Requests', prompt: 'May special request po ba? (hal. walang sibuyas)', description: 'Cooking requests or delivery notes.' },
      phrasings: ['Order po ng 2 Chicken Inasal', 'Pa-deliver po ng family meal', 'Can I order pancit for 4?', 'Isang Sinigang po, delivery', '3 Cheese Sticks po'],
      compose: 'Use only the POS order result: reference, items, total, cash on delivery. Never say an order was placed unless the tool returned ok. Do not promise a delivery time.',
    }),
    {
      name: 'reservation', scope: 'bookings', description: 'Customer wants to reserve a table: how many people, the day and time. Staff confirm it.', priority: 85, flow_mode: 'guided',
      slot_schema: [req(slot('request', 'string', 'Reservation', 'Ilan po kayo, at anong araw at oras?', { example: '6 pax, Sabado 7pm', description: 'One line: party size, day and time, and any occasion.' }))],
      tool_name: 'handoff.human', tool_payload_map: { reason: 'request' }, requires_tool: true, confirmation_required: true,
      next_intents: ['menu'],
      metadata: { compose_prompt: 'Say the request was passed to staff, who will confirm the table here. Never say the table is booked.' },
      phrasings: ['Pa-reserve po ng table for 6', 'Reservation po sa Sabado 7pm', 'Can I book a table?', 'May bakante po ba bukas ng gabi?'],
    },
    orderStatus('ORD-20261205-0012'), orderCancel, paymentMethods,
    talkToStaff(['Mali po ang dumating na order', 'Malamig na po yung pagkain']),
  ],

  PHARMACY: () => [
    catalog('medicine_availability', 'Customer asks whether a medicine or health product is available and its price.',
      ['May Biogesic po ba kayo?', 'Available po ba ang amoxicillin?', 'Magkano po ang vitamin C?', 'Do you have Neozep?', 'May stock po ba ng losartan?'],
      'List the matching products with POS price and stock. Do not recommend a medicine or a dose.'),
    order({
      name: 'medicine_order', description: 'Customer orders medicines or health products for delivery.',
      item: { label: 'Medicine', prompt: 'Anong gamot po at anong strength? (hal. Losartan 50mg)', example: 'Losartan 50mg', description: 'Product words with strength.' },
      quantity: { label: 'Quantity', prompt: 'Ilan pong piraso o banig?', example: '30', max: 200 },
      phrasings: ['Order po ng Biogesic 20 pcs', 'Pa-deliver po ng losartan', 'Can I order vitamin C?', 'Bibili po ako ng 2 banig ng Neozep'],
      compose: 'Use only the POS order result: reference, items, total, cash on delivery. Remind the customer that prescription medicines need the prescription shown on delivery.',
    }),
    {
      name: 'prescription_policy', scope: 'policy', description: 'Customer asks whether they need a prescription, or about senior citizen / PWD discounts.', priority: 70, flow_mode: 'open',
      system_prompt: 'Prescription (Rx) medicines such as antibiotics and maintenance medicines are sold only with a valid prescription. Senior citizen and PWD discounts need the ID. Answer from store knowledge; never advise on which medicine to take.',
      next_intents: ['medicine_order', 'pharmacist_question'],
      metadata: { compose_prompt: 'Answer the policy question briefly from the store facts.', tool_names: ['knowledge.search'] },
      phrasings: ['Kailangan po ba ng reseta?', 'May senior discount po ba?', 'Do I need a prescription for antibiotics?', 'May PWD discount po?'],
    },
    {
      ...talkToStaff(),
      name: 'pharmacist_question',
      description: 'Customer asks for medical advice: which medicine to take, dosage, side effects, interactions. Only a pharmacist answers.',
      priority: 110,
      slot_schema: [req(slot('reason', 'string', 'Question', 'Ano po ang tanong para sa pharmacist?', { description: 'The health question in one line.' }))],
      metadata: { compose_prompt: 'Do not give any medical advice. Say a pharmacist will reply here; if it is an emergency, tell them to go to the nearest hospital.' },
      phrasings: ['Ano po ang magandang gamot sa ubo?', 'Ilang beses po iinumin ang amoxicillin?', 'Pwede po bang sabay ang biogesic at neozep?', 'What should I take for fever?'],
    },
    orderStatus('RX-20261205-0004'), orderCancel, paymentMethods, talkToStaff(),
  ],

  WHOLESALE: () => [
    catalog('bulk_prices', 'Customer asks wholesale or per-case prices, or what products the store carries.',
      ['Magkano po per case ang sardinas?', 'Wholesale price po ng bigas', 'Price list po', 'How much per box?', 'Ano pong brands ng noodles meron kayo?'],
      'List the matching items with their POS prices per unit as the POS gives them.'),
    {
      name: 'stock_check', scope: 'products', description: 'Customer asks whether an item is in stock and how many are available.', priority: 72, flow_mode: 'open',
      slot_schema: [req(slot('item', 'string', 'Item', 'Anong item po ang titingnan ko?', { description: 'Words naming the product.' }))],
      tool_name: 'product_informations', tool_payload_map: { query: 'item' }, requires_tool: true, next_intents: ['bulk_order'],
      metadata: { compose_prompt: 'Give the availability the POS returned. Never guess stock.' },
      phrasings: ['May stock pa po ba ng Lucky Me?', 'Ilan pa po ang available na softdrinks?', 'Is cooking oil in stock?'],
    },
    order({
      name: 'bulk_order', description: 'Store or reseller orders goods in bulk for delivery: items, quantity, where and when.',
      item: { label: 'Item', prompt: 'Anong item po at anong size? (hal. Coke 1.5L case)', example: 'Lucky Me Pancit Canton case', description: 'Product words, with size or pack.' },
      quantity: { label: 'Quantity', prompt: 'Ilan pong case o piraso?', example: '10', max: 500 },
      notes: { label: 'Notes', prompt: 'May iba pa po bang bilin?', description: 'Delivery notes, other items to add.' },
      phrasings: ['Order po ng 10 case Coke', 'Pa-deliver po ng 5 sako bigas', 'Bulk order for my sari-sari store', '20 box po ng sardinas, delivery bukas'],
    }),
    {
      ...accountBalance,
      name: 'account_statement',
      description: 'Customer asks their balance, credit, due amount, or account statement.',
      tool_name: 'customer_statement',
      metadata: { compose_prompt: 'State the balance and recent charges and payments exactly as the POS returned them.', tool_names: ['customer_account'] },
      phrasings: ['Magkano pa po ang balance ko?', 'Pa-send po ng statement', 'How much do I still owe?', 'Kailan po due ng utang ko?'],
    },
    orderStatus('WS-20261205-0007'), orderCancel, paymentMethods, talkToStaff(),
  ],

  RETAIL: () => [
    catalog('product_prices', 'Customer asks whether the store carries an item, its price or if it is in stock.',
      ['Magkano po ang shampoo?', 'May stock pa po ba ng Milo?', 'How much is this?', 'Ano pong available na sabon?', 'Price list po']),
    order({
      name: 'item_order', description: 'Customer orders items for delivery: which item, how many, where and when.',
      item: { label: 'Item', prompt: 'Anong item po ang oorderin?', example: 'Milo 1kg', description: 'Words naming the product, with size.' },
      quantity: { label: 'Quantity', prompt: 'Ilan po?', example: '2', max: 100 },
      notes: { label: 'Notes', prompt: 'May iba pa po bang bilin?', description: 'Delivery notes or other items to add.' },
      phrasings: ['Order po ng 2 Milo 1kg', 'Pa-deliver po ng bigas', 'Can I order 3 packs of diapers?', 'Bibili po ako ng 1 case Coke'],
    }),
    orderStatus('RT-20261205-0005'), orderCancel, accountBalance, paymentMethods, talkToStaff(),
  ],

  LAUNDRY: () => [
    {
      name: 'laundry_prices', scope: 'products', description: 'Customer asks laundry rates: wash, dry, fold, iron or dry clean, per load or per piece, and express.', priority: 75, flow_mode: 'open',
      slot_schema: [slot('item', 'string', 'Item', 'Anong damit o serbisyo po? (hal. comforter, wash-dry-fold)', { description: 'Cloth type or service words; empty lists everything.' })],
      tool_name: 'laundry_price_list', tool_payload_map: { item: 'item' }, requires_tool: true, next_intents: ['laundry_pickup'],
      metadata: { compose_prompt: 'List the matching rates exactly as the POS returned them, normal and express. Never quote a price the POS did not return.' },
      phrasings: ['Magkano po per kilo?', 'Magkano po ang comforter?', 'How much is wash dry fold?', 'May express po ba?', 'Rates po ng laundry'],
    },
    {
      name: 'laundry_pickup', scope: 'orders', description: 'Customer books a laundry pickup: the day, address, services and express.', priority: 90, flow_mode: 'guided', confidence_threshold: 0.6,
      slot_schema: [
        req(slot('schedule', 'string', 'Pickup day', 'Kailan po namin kukunin? (ngayon / bukas / petsa)', { example: 'bukas', description: 'today, tomorrow or a date (YYYY-MM-DD).' })),
        slot('window', 'string', 'Time', 'Anong oras po mas maganda? (hal. 9-12am)', { description: 'Optional time window.' }),
        slot('address', 'string', 'Pickup address', 'Saan po namin kukunin? (house no., street, barangay)', { example: '12 Mabini St., Brgy. Concepcion', description: 'Leave empty to use the address on the customer account.' }),
        slot('services', 'string', 'Services', 'Anong serbisyo po? (wash, dry, fold, iron, dry clean)', { example: 'wash dry fold', description: 'Service words.' }),
        slot('name', 'string', 'Customer name', 'Ano po ang pangalan para sa pickup?', { description: 'Only needed for a new customer.' }),
      ],
      tool_name: 'laundry_pickup_schedule',
      tool_payload_map: { schedule: 'schedule', window: 'window', address: 'address', services: 'services', name: 'name' },
      requires_tool: true, confirmation_required: true, next_intents: ['next_delivery', 'order_status'],
      metadata: { compose_prompt: 'Use only the POS result: reference and pickup day. Never say a pickup is booked unless the tool returned ok.' },
      phrasings: ['Pa-pickup po ng labada bukas', 'Can you pick up my laundry?', 'Pakuha po ng damit dito sa bahay', 'Book pickup po, wash dry fold'],
    },
    {
      name: 'next_delivery', scope: 'orders', description: 'Customer asks when their laundry will be picked up or delivered.', priority: 78, flow_mode: 'guided',
      tool_name: 'next_delivery', requires_tool: true, next_intents: ['order_status'],
      metadata: { compose_prompt: 'Give the next pickup or delivery exactly as the POS returned it, or say none is scheduled.' },
      phrasings: ['Kailan po ide-deliver ang labada ko?', 'When is my pickup?', 'Kukunin po ba bukas?'],
    },
    orderStatus('LD-20261205-0008'), accountBalance, paymentMethods,
    talkToStaff(['May nawawala po akong damit', 'May mantsa pa rin po']),
  ],

  SERVICES: () => [
    catalog('service_prices', 'Customer asks what services the store offers and their prices.',
      ['Magkano po ang service?', 'Ano pong mga serbisyo ninyo?', 'How much for a repair?', 'Rates po'],
      'List the matching services with their POS prices. Never quote a price the POS did not return.'),
    {
      name: 'booking', scope: 'bookings', description: 'Customer wants to book a service appointment: what, which day and time. Staff confirm it.', priority: 85, flow_mode: 'guided',
      slot_schema: [req(slot('request', 'string', 'Booking', 'Anong serbisyo po, at anong araw at oras?', { example: 'aircon cleaning, Sabado 10am', description: 'One line: the service, day and time.' }))],
      tool_name: 'handoff.human', tool_payload_map: { reason: 'request' }, requires_tool: true, confirmation_required: true,
      next_intents: ['service_prices'],
      metadata: { compose_prompt: 'Say the request was passed to staff, who will confirm the schedule here. Never say it is booked.' },
      phrasings: ['Pa-book po ng appointment', 'Can I schedule a service?', 'Available po ba kayo bukas?', 'Pa-schedule po sa Sabado'],
    },
    orderStatus('SV-20261205-0002'), accountBalance, paymentMethods, talkToStaff(),
  ],
};

export const BUSINESS_TYPES = Object.keys(SETS);

/**
 * The intent set for a POS business type (WATER_REFILLING, LPG_REFILLING, RESTAURANT, PHARMACY,
 * WHOLESALE, RETAIL, LAUNDRY, SERVICES), always starting with the general assistant; null for an
 * unknown type.
 */
export function businessIntents(type) {
  const make = SETS[String(type || '').toUpperCase()];
  if (!make) return null;
  const set = make();
  const names = set.map((i) => i.name);
  const general = { ...GENERAL_ASSISTANT, next_intents: names.filter((n) => n !== 'talk_to_staff').slice(0, 6).concat('talk_to_staff') };
  return [general, ...set.map((i) => ({ ...i, next_intents: (i.next_intents || []).filter((n) => names.includes(n)) }))];
}
