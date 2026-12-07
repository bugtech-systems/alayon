// A sandboxed stand-in for the Alayon POS. Every session gets its own copy, so
// simulations and chats never touch real store data. All records are samples.

export function createPos() {
  return {
    products: [
      { code: 'round', name: 'Round 5-gallon refill', price: 30 },
      { code: 'slim', name: 'Slim 5-gallon refill', price: 25 },
      { code: 'alkaline', name: 'Alkaline round refill', price: 45 },
      { code: 'new_round', name: 'New round gallon with water', price: 230 },
    ],
    deliveryFee: 0,
    customers: {
      '09175550411': {
        first_name: 'Ana', last_name: 'Sample', balance: 120, bottlesHeld: 3, deposits: 0,
        subscribed: true, plan: 'Weekly 3 round', usualDay: 'Saturday', address: 'Purok 2, Brgy. Sample',
        referrals: [{ name: 'Ben', status: 'reward pending' }],
      },
      '09175550999': {
        first_name: 'Carlo', last_name: 'Example', balance: 0, bottlesHeld: 1, deposits: 150,
        subscribed: false, plan: null, usualDay: null, address: 'Blk 4, Brgy. Example', referrals: [],
      },
    },
    orders: [
      { id: 'RF-20261207-0002', contact: '09175550411', items: [{ code: 'slim', qty: 2 }], total: 50, status: 'queued', schedule: 'tomorrow 8–10 AM', channel: 'online' },
      { id: 'RF-20261205-0001', contact: '09175550411', items: [{ code: 'round', qty: 3 }], total: 90, status: 'out for delivery', schedule: 'today 3–5 PM' },
      { id: 'RF-20261128-0007', contact: '09175550411', items: [{ code: 'round', qty: 3 }], total: 90, status: 'delivered', schedule: 'Nov 28' },
    ],
    seq: 2,
    terms: 'Weekly or twice-weekly deliveries, pay on delivery or by GCash/Maya, cancel any time by texting STOP.',
  };
}

const peso = (n) => `₱${Number(n).toLocaleString('en-PH')}`;
const product = (pos, code) => pos.products.find((p) => p.code === code) || pos.products[0];
const cust = (pos, contact) => pos.customers[contact];

// Each tool: { write, run(pos, input) -> {ok, data|error}, summary(data) -> string }
export const TOOLS = {
  'water.products.list': {
    write: false,
    run: (pos) => ({ ok: true, data: { products: pos.products } }),
    summary: (d) => d.products.map((p) => `${p.name}: ${peso(p.price)}`).join('\n'),
  },
  'water.order.quote': {
    write: false,
    run: (pos, i) => {
      const p = product(pos, i.size || 'round');
      const qty = Number(i.quantity) || 1;
      return { ok: true, data: { item: p.name, code: p.code, qty, unit: p.price, total: p.price * qty, schedule: i.schedule || 'next available slot' } };
    },
    summary: (d) => `${d.qty} × ${d.item} at ${peso(d.unit)} = ${peso(d.total)}, delivery ${d.schedule}`,
  },
  'water.order.create': {
    write: true,
    run: (pos, i) => {
      const p = product(pos, i.size || 'round');
      const qty = Number(i.quantity) || 1;
      pos.seq += 1;
      const id = `RF-20261207-${String(pos.seq).padStart(4, '0')}`;
      const order = { id, contact: i.contact_number || 'walk-in', items: [{ code: p.code, qty }], total: p.price * qty, status: 'queued', schedule: i.schedule || 'next available slot' };
      pos.orders.unshift(order);
      return { ok: true, data: order };
    },
    summary: (d) => `Order ${d.id} placed: ${d.items[0].qty} × ${d.items[0].code}, ${peso(d.total)}, ${d.schedule}`,
  },
  'water.order.status': {
    write: false,
    run: (pos, i) => {
      const o = i.order_id ? pos.orders.find((x) => x.id === i.order_id) : pos.orders.find((x) => !i.contact_number || x.contact === i.contact_number);
      return o ? { ok: true, data: o } : { ok: false, error: 'No matching order' };
    },
    summary: (d) => `Order ${d.id} is ${d.status} (${d.schedule}), total ${peso(d.total)}`,
  },
  'water.orders.list': {
    write: false,
    run: (pos, i) => ({ ok: true, data: { orders: pos.orders.filter((o) => !i.contact_number || o.contact === i.contact_number).slice(0, Number(i.limit) || 5) } }),
    summary: (d) => (d.orders.length ? d.orders.map((o) => `${o.id}: ${o.status}, ${peso(o.total)}`).join('\n') : 'No orders on file'),
  },
  'water.order.cancel': {
    write: true,
    run: (pos, i) => {
      const o = i.order_id ? pos.orders.find((x) => x.id === i.order_id) : pos.orders.find((x) => x.status === 'queued');
      if (!o) return { ok: false, error: 'No queued order to cancel' };
      if (o.status !== 'queued') return { ok: false, error: `Order ${o.id} is already ${o.status}` };
      o.status = 'cancelled';
      return { ok: true, data: o };
    },
    summary: (d) => `Order ${d.id} cancelled`,
  },
  'water.next_delivery': {
    write: false,
    run: (pos, i) => {
      const open = pos.orders.find((o) => ['queued', 'out for delivery'].includes(o.status) && (!i.contact_number || o.contact === i.contact_number));
      const c = i.contact_number && cust(pos, i.contact_number);
      return { ok: true, data: { open: open || null, recurring: c?.usualDay || null } };
    },
    summary: (d) => (d.open ? `Order ${d.open.id} arrives ${d.open.schedule}` : d.recurring ? `Your regular delivery is every ${d.recurring}` : 'No delivery is scheduled'),
  },
  'account.summary': {
    write: false,
    run: (pos, i) => {
      const c = cust(pos, i.contact_number);
      return c ? { ok: true, data: { name: c.first_name, balance: c.balance, bottlesHeld: c.bottlesHeld, subscribed: c.subscribed } } : { ok: false, error: 'Number not found in POS' };
    },
    summary: (d) => `${d.name}: balance ${peso(d.balance)}, ${d.bottlesHeld} gallons held, ${d.subscribed ? 'subscribed' : 'not subscribed'}`,
  },
  'container.status': {
    write: false,
    run: (pos, i) => {
      const c = cust(pos, i.contact_number);
      return c ? { ok: true, data: { bottlesHeld: c.bottlesHeld, deposits: c.deposits } } : { ok: false, error: 'Number not found in POS' };
    },
    summary: (d) => `${d.bottlesHeld} of the store's gallons are with you; deposits ${peso(d.deposits)}`,
  },
  'galoan.status': {
    write: false,
    run: (pos, i) => TOOLS['container.status'].run(pos, i),
    summary: (d) => `Galoan: ${d.bottlesHeld} gallons lent, deposits ${peso(d.deposits)}`,
  },
  'water.profile.get': {
    write: false,
    run: (pos, i) => {
      const c = cust(pos, i.contact_number);
      return c ? { ok: true, data: { usualDay: c.usualDay, plan: c.plan, address: c.address } } : { ok: false, error: 'Number not found in POS' };
    },
    summary: (d) => `Plan: ${d.plan || 'none'}; usual day: ${d.usualDay || 'not set'}; address: ${d.address}`,
  },
  'referral.list': {
    write: false,
    run: (pos, i) => ({ ok: true, data: { referrals: cust(pos, i.contact_number)?.referrals || [] } }),
    summary: (d) => (d.referrals.length ? d.referrals.map((r) => `${r.name}: ${r.status}`).join('\n') : 'No referrals yet'),
  },
  'subscription.terms': {
    write: false,
    run: (pos) => ({ ok: true, data: { terms: pos.terms } }),
    summary: (d) => d.terms,
  },
  'subscription.create': {
    write: true,
    run: (pos, i) => {
      const c = pos.customers[i.contact_number] || (pos.customers[i.contact_number] = { first_name: i.first_name, last_name: i.last_name, balance: 0, bottlesHeld: 0, deposits: 0, referrals: [] });
      c.subscribed = true;
      c.plan = c.plan || 'Weekly 2 round';
      return { ok: true, data: { contact: i.contact_number, plan: c.plan } };
    },
    summary: (d) => `Subscribed ${d.contact} to ${d.plan}`,
  },
  'subscription.status': {
    write: false,
    run: (pos, i) => ({ ok: true, data: { subscribed: !!cust(pos, i.contact_number)?.subscribed, plan: cust(pos, i.contact_number)?.plan || null } }),
    summary: (d) => (d.subscribed ? `Subscribed: ${d.plan}` : 'Not subscribed'),
  },
  'subscription.stop': {
    write: true,
    run: (pos, i) => {
      const c = cust(pos, i.contact_number);
      if (!c) return { ok: false, error: 'Number not found in POS' };
      c.subscribed = false;
      return { ok: true, data: { contact: i.contact_number } };
    },
    summary: (d) => `Subscription messages stopped for ${d.contact}`,
  },
};

export function callTool(pos, name, input) {
  const tool = TOOLS[name];
  if (!tool) return { tool: name, input, ok: false, error: `Unknown tool ${name}`, write: false };
  const res = tool.run(pos, input || {});
  return { tool: name, input, write: tool.write, ok: res.ok, output: res.data, error: res.error, summary: res.ok ? tool.summary(res.data) : res.error };
}

export const TOOL_NAMES = Object.keys(TOOLS);
