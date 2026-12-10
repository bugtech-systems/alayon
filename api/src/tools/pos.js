// src/tools/pos.js
// Agent tools backed by the Alayon POS API (see src/pos/client.js).
//
// Loaded last, so when POS is configured these replace the legacy tools of the
// same name that read the old water-refill tables. The names and arguments the
// trained intents use stay the same (water.products.list, account.summary,
// container.status, water.orders.list, water.order.create, ...).
//
// Left on the AI database on purpose: subscription.* (the SMS assistant opt-in,
// an AI-platform record), referral.*, knowledge.*, handoff.*, learn.*.
'use strict';

import crypto from 'node:crypto';
import { posEnabled, posGet, posPost, posPatch, posStore, invalidate, PosError } from '../pos/client.js';
import {
  php, pesos, toCents, phoneKey, posPhone,
  listCustomers, resolveToolCustomer, customerView,
  getCatalog, matchProducts, pickRefillProduct, productWordsFromMessage,
  customerServiceOrders, serviceOrderView, listServiceOrders, listOnlineOrders, onlineOrderAsJob, OPEN_STATUSES,
  customerRecurring,
} from '../pos/data.js';

const NOT_FOUND = {
  ok: false,
  message: 'Wala pa po kayong account sa tindahan sa numerong ito. Hindi ko po mahanap ang customer record.',
  data: { found: false },
};

/** Turns a POS refusal into a tool result the composer can explain (never a crash). */
function fail(e, what) {
  if (e instanceof PosError) {
    return { ok: false, message: `${what}: ${e.message}`, data: { pos_error: e.code, status: e.status, details: e.details ?? null } };
  }
  throw e;
}

const todayIso = () => new Date().toISOString().slice(0, 10);

/** "tomorrow", "bukas", "2026-12-08", "today/ngayon" → YYYY-MM-DD in Manila, or null. */
export function parseSchedule(text) {
  const s = String(text || '').trim().toLowerCase();
  if (!s) return null;
  const iso = s.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (iso) return iso[0];
  const manila = new Date(Date.now() + 8 * 3600_000);
  const day = (offset) => new Date(manila.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
  if (/\b(today|ngayon|now)\b/.test(s)) return day(0);
  if (/\b(tomorrow|bukas|buwas)\b/.test(s)) return day(1);
  if (/\b(sa makalawa|day after tomorrow)\b/.test(s)) return day(2);
  return null;
}

/**
 * Legacy tools over the old water-refill business tables with no POS-backed
 * replacement here. With POS on they would answer from stale data, so they are
 * removed; POS staff screens do these jobs (dispatch, stock adjustments, edits).
 */
export const RETIRED_WITH_POS = [
  'water.order.update', 'water.orders.stats',
  'report.customers.summary', 'report.orders.summary', 'report.payments.summary',
  'report.water_profiles.summary', 'report.operations.dashboard',
  'customer.update', 'customer.address.save', 'water_profile.update',
  'inventory.adjust', 'jug_movement.history', 'jug_movement.record',
  'order.create', 'order.update_status', 'schedule.deliveries',
];

export default ({ register, unregister }) => {
  if (!posEnabled()) return; // legacy tools stay in charge
  for (const name of RETIRED_WITH_POS) unregister?.(name);

  /* ── Store and catalog ─────────────────────────────────────── */

  register({
    name: 'pos.store.info',
    description: 'The store this assistant serves: name, business type and the payment methods it accepts (Cash, GCash, Maya, Card, ...).',
    mutating: false,
    args: {},
    async handler() {
      try {
        const [{ merchant }, methods] = await Promise.all([posStore(), posGet('/payment-methods')]);
        const active = (methods || []).filter((m) => m.isActive && !m.deletedAt);
        return {
          ok: true,
          message: `${merchant?.name || 'The store'} accepts ${active.map((m) => m.name).join(', ') || 'cash'}.`,
          data: {
            store: merchant ? { name: merchant.name, slug: merchant.slug, business_type: merchant.businessType } : null,
            payment_methods: active.map((m) => ({ name: m.name, kind: m.kind, account_name: m.accountName || null, account_number: m.accountNumber || null })),
          },
        };
      } catch (e) { return fail(e, 'Could not read the store details'); }
    },
  });

  register({
    name: 'water.products.list',
    description: 'List the store\'s products and current prices from the POS catalog (refills, containers and deposits, bottled water, ice).',
    mutating: false,
    args: { query: 'string' },
    async handler({ args = {} } = {}) {
      try {
        const { products } = await getCatalog();
        const rows = (args.query ? matchProducts(products, args.query) : products).filter((p) => !p.sold_out);
        return {
          ok: true,
          message: rows.length ? `${rows.length} product(s): ${rows.slice(0, 8).map((p) => `${p.name} ${p.price_display}`).join('; ')}` : 'No matching products.',
          data: { products: rows.slice(0, 20), currency: 'PHP' },
        };
      } catch (e) { return fail(e, 'Could not read the price list'); }
    },
  });

  register({
    name: 'product.inquiry',
    description: 'Search products by words ("5 gallon round", "slim", "alkaline", "ice") and return price and availability from the POS catalog.',
    mutating: false,
    args: { query: 'string', product_id: 'string' },
    required_args: [],
    async handler({ args = {} } = {}) {
      try {
        const { products } = await getCatalog();
        const rows = args.product_id ? products.filter((p) => p.product_id === args.product_id) : matchProducts(products, args.query || '');
        if (!rows.length) return { ok: true, message: 'No product matches that.', data: { products: [], query: args.query || null } };
        return {
          ok: true,
          message: rows.slice(0, 5).map((p) => `${p.name}: ${p.price_display}${p.sold_out ? ' (sold out)' : ''}`).join('; '),
          data: { products: rows.slice(0, 10), currency: 'PHP' },
        };
      } catch (e) { return fail(e, 'Could not search the catalog'); }
    },
  });

  /* ── Customers ─────────────────────────────────────────────── */

  register({
    name: 'customer.search',
    description: 'Search store customers in the POS by name, phone or address.',
    mutating: false,
    args: { query: 'string', limit: 'integer' },
    required_args: ['query'],
    async handler({ args = {} } = {}) {
      try {
        const q = String(args.query || '').trim().toLowerCase();
        const key = phoneKey(q);
        const rows = (await listCustomers()).filter((c) =>
          (key && key.length >= 7 && phoneKey(c.phone)?.includes(key)) ||
          c.name.toLowerCase().includes(q) || (c.address || '').toLowerCase().includes(q));
        const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
        return { ok: true, message: `${rows.length} customer(s) found.`, data: { customers: rows.slice(0, limit).map(customerView) } };
      } catch (e) { return fail(e, 'Could not search customers'); }
    },
  });

  register({
    name: 'customer.profile',
    description: 'A customer\'s POS profile: name, phone, addresses, balance owed, bottles held, deposits and recurring deliveries.',
    mutating: false,
    args: { customer_id: 'string', contact_number: 'phone' },
    required_args: [],
    async handler(ctx = {}) {
      try {
        const c = await resolveToolCustomer(ctx);
        if (!c) return NOT_FOUND;
        const [recurring, jobs] = await Promise.all([customerRecurring(c), customerServiceOrders(c)]);
        return {
          ok: true,
          message: `${c.name}: balance ${php(c.balanceCents)}, ${c.bottlesHeld} bottle(s) held.`,
          data: { ...customerView(c), recurring_deliveries: recurring, recent_orders: jobs.slice(0, 5).map(serviceOrderView) },
        };
      } catch (e) { return fail(e, 'Could not read the customer'); }
    },
  });

  register({
    name: 'customer.create',
    description: 'Add a new store customer in the POS (name, phone, optional one-line address).',
    mutating: true,
    args: { name: 'string', first_name: 'string', last_name: 'string', phone: 'phone', contact_number: 'phone', address: 'string', note: 'string' },
    required_args: ['name', 'phone'],
    async handler({ args = {}, session } = {}) {
      const name = String(args.name || [args.first_name, args.last_name].filter(Boolean).join(' ')).trim();
      const phone = args.phone || args.contact_number || session?.contact_number;
      if (!name || !phone) return { ok: false, message: 'Name and phone number are required.' };
      try {
        const existing = await resolveToolCustomer({ args: { contact_number: phone } });
        if (existing) return { ok: true, message: `${existing.name} is already a customer.`, data: { ...customerView(existing), created: false } };
        const created = await posPost('/customers', {
          id: crypto.randomUUID(), name, phone: posPhone(phone),
          address: String(args.address || '').trim(), note: String(args.note || 'Added by the Alayon AI assistant').slice(0, 300),
        });
        invalidate('customers');
        return { ok: true, message: `Customer ${created.name} added.`, data: { ...customerView(created), created: true } };
      } catch (e) { return fail(e, 'Could not add the customer'); }
    },
  });

  /* ── Account, bottles, deposits ────────────────────────────── */

  async function accountSummary(ctx) {
    const c = await resolveToolCustomer(ctx);
    if (!c) return NOT_FOUND;
    const [recurring, jobs] = await Promise.all([customerRecurring(c), customerServiceOrders(c)]);
    const open = jobs.filter((j) => OPEN_STATUSES.has(j.status));
    const last = jobs[0] ? serviceOrderView(jobs[0]) : null;
    const parts = [
      `Balance ${php(c.balanceCents)}${c.balanceCents > 0 ? ' owed' : c.balanceCents < 0 ? ' paid ahead' : ''}`,
      `${c.bottlesHeld} bottle(s) held`,
      c.depositsHeldCents ? `deposits ${php(c.depositsHeldCents)}` : null,
      `${open.length} open order(s)`,
      recurring.filter((r) => r.active).length ? `${recurring.filter((r) => r.active).length} recurring delivery(ies)` : null,
    ].filter(Boolean);
    return {
      ok: true,
      message: `${c.name}: ${parts.join(', ')}.`,
      data: {
        ...customerView(c),
        open_orders: open.map(serviceOrderView),
        last_order: last,
        recurring_deliveries: recurring,
      },
    };
  }

  register({
    name: 'account.summary',
    description: 'Factual account summary from the POS: balance owed, bottles held, deposits, open orders, last order and recurring deliveries.',
    mutating: false,
    args: { contact_number: 'phone' },
    async handler(ctx = {}) {
      try { return await accountSummary(ctx); } catch (e) { return fail(e, 'Could not read the account'); }
    },
  });

  const profileTool = (name, description) => register({
    name,
    description,
    mutating: false,
    args: { contact_number: 'phone', customer_id: 'string' },
    required_args: [],
    async handler(ctx = {}) {
      try {
        const c = await resolveToolCustomer(ctx);
        if (!c) return NOT_FOUND;
        const recurring = await customerRecurring(c);
        const next = recurring.filter((r) => r.active).sort((a, b) => String(a.next_delivery_on).localeCompare(String(b.next_delivery_on)))[0] || null;
        return {
          ok: true,
          message: next
            ? `${c.name} gets ${next.qty} × ${next.product} every ${next.every_days || '?'} day(s); next on ${next.next_delivery_on}.`
            : `${c.name} has no recurring delivery.`,
          data: { ...customerView(c), recurring_deliveries: recurring, next_recurring_delivery: next },
        };
      } catch (e) { return fail(e, 'Could not read the water profile'); }
    },
  });
  profileTool('water.profile.get', 'The customer\'s water profile from the POS: recurring deliveries (product, quantity, schedule, window), bottles held, deposits, balance and credit limit.');
  profileTool('water.profile.summary', 'Short water profile from the POS (recurring delivery, bottles held, balance).');
  profileTool('water_profile.get', 'The customer\'s water profile and recurring deliveries from the POS.');

  const containerTool = (name, description) => register({
    name,
    description,
    mutating: false,
    args: { contact_number: 'phone' },
    async handler(ctx = {}) {
      try {
        const c = await resolveToolCustomer(ctx);
        if (!c) return NOT_FOUND;
        return {
          ok: true,
          message: `${c.name} holds ${c.bottlesHeld} of the store's container(s)${c.depositsHeldCents ? ` with ${php(c.depositsHeldCents)} in deposits` : ''}.`,
          data: {
            customer_id: c.id, name: c.name,
            bottles_held: c.bottlesHeld ?? 0,
            deposits_held_php: pesos(c.depositsHeldCents),
            deposits_held_display: php(c.depositsHeldCents),
          },
        };
      } catch (e) { return fail(e, 'Could not read the containers'); }
    },
  });
  containerTool('container.status', 'How many of the store\'s containers (gallons) the customer holds now, and the deposits paid on them (POS).');
  containerTool('galoan.status', 'Container loan (galoan) balance: gallons the customer holds and the deposits on them (POS).');

  register({
    name: 'payment.history',
    description: 'The customer\'s account statement from the POS: charges, payments and returns, and what they owe.',
    mutating: false,
    args: { customer_id: 'string', contact_number: 'phone', limit: 'integer' },
    required_args: [],
    async handler(ctx = {}) {
      try {
        const c = await resolveToolCustomer(ctx);
        if (!c) return NOT_FOUND;
        const st = await posGet(`/customers/${c.id}/statement`);
        const limit = Math.min(Math.max(Number(ctx.args?.limit) || 10, 1), 50);
        const entries = (st?.entries || []).slice(-limit).reverse().map((e) => ({
          kind: e.kind, at: e.at, reference: e.reference,
          charge_php: pesos(e.chargeCents), payment_php: pesos(e.paymentCents ?? e.creditCents ?? 0),
        }));
        return {
          ok: true,
          message: `Balance ${php(st?.aging?.balanceCents ?? c.balanceCents)}; ${entries.length} recent entr${entries.length === 1 ? 'y' : 'ies'}.`,
          data: { customer_id: c.id, name: c.name, balance_php: pesos(st?.aging?.balanceCents ?? c.balanceCents), entries },
        };
      } catch (e) { return fail(e, 'Could not read the statement'); }
    },
  });

  register({
    name: 'payment.record',
    description: 'Record a payment the customer made on their account (cash, GCash, Maya, bank transfer) in the POS.',
    mutating: true,
    args: { contact_number: 'phone', amount: 'number', method: 'string', reference: 'string' },
    async handler(ctx = {}) {
      const { args = {} } = ctx;
      const amountCents = toCents(args.amount);
      if (amountCents <= 0) return { ok: false, message: 'Enter the amount paid.' };
      const method = String(args.method || 'CASH').toUpperCase().replace(/[^A-Z_]/g, '');
      const METHODS = { CASH: 'CASH', GCASH: 'GCASH', MAYA: 'MAYA', PAYMAYA: 'MAYA', CARD: 'CARD', BANK: 'BANK_TRANSFER', BANK_TRANSFER: 'BANK_TRANSFER' };
      try {
        const c = await resolveToolCustomer(ctx);
        if (!c) return NOT_FOUND;
        const paid = await posPost(`/customers/${c.id}/payments`, {
          id: crypto.randomUUID(), amountCents, method: METHODS[method] || 'CASH',
          reference: String(args.reference || '').slice(0, 80), note: 'Recorded by the Alayon AI assistant',
        });
        invalidate('customers');
        return { ok: true, message: `Payment of ${php(amountCents)} recorded for ${c.name}.`, data: { payment_id: paid?.id || null, amount_php: pesos(amountCents) } };
      } catch (e) { return fail(e, 'Could not record the payment'); }
    },
  });

  /* ── Orders (POS jobs) ─────────────────────────────────────── */

  const contactOf = (ctx = {}) => ctx.args?.contact_number || ctx.args?.phone || ctx.contactNumber || ctx.session?.contact_number || null;

  const listOrders = async (ctx = {}) => {
    const { args = {} } = ctx;
    const c = await resolveToolCustomer(ctx);
    const status = String(args.status || 'all').toLowerCase();
    let jobs = await customerServiceOrders(c, { phone: contactOf(ctx) });
    if (!c && !jobs.length) return NOT_FOUND;
    if (['pending', 'processing', 'open', 'active'].includes(status)) jobs = jobs.filter((j) => OPEN_STATUSES.has(j.status));
    else if (['completed', 'delivered'].includes(status)) jobs = jobs.filter((j) => ['DELIVERED', 'CLAIMED', 'COMPLETED'].includes(j.status));
    else if (status === 'cancelled') jobs = jobs.filter((j) => j.status === 'CANCELLED');
    else if (status === 'out_for_delivery') jobs = jobs.filter((j) => j.status === 'OUT_FOR_DELIVERY');
    const counts = {};
    for (const j of jobs) counts[j.status] = (counts[j.status] || 0) + 1;
    const limit = Math.min(Math.max(Number(args.limit) || 5, 1), 20);
    const recent = jobs.slice(0, limit).map(serviceOrderView);
    return {
      ok: true,
      message: jobs.length
        ? `${c?.name || 'This customer'} has ${jobs.length} order(s); latest ${recent[0].reference}${recent[0].source === 'online' ? ' (online order)' : ''} is ${recent[0].status_label}.`
        : `${c?.name || 'This customer'} has no orders${status !== 'all' ? ` with status ${status}` : ''}.`,
      data: { customer_id: c?.id || null, name: c?.name || jobs[0]?.customerName || null, total: jobs.length, by_status: counts, orders: recent },
    };
  };

  register({
    name: 'water.orders.list',
    description: 'List the customer\'s recent orders from the POS with a status summary (queued, filled, out for delivery, delivered, cancelled). Use for "what are my orders", "may pending ba ako".',
    mutating: false,
    args: { contact_number: 'phone', status: 'string', limit: 'number' },
    async handler(ctx) { try { return await listOrders(ctx); } catch (e) { return fail(e, 'Could not list the orders'); } },
  });
  register({
    name: 'order.history',
    description: 'Order history from the POS for a customer.',
    mutating: false,
    args: { customer_id: 'string', contact_number: 'phone', status: 'string', limit: 'integer' },
    required_args: [],
    async handler(ctx) { try { return await listOrders(ctx); } catch (e) { return fail(e, 'Could not list the orders'); } },
  });

  async function findOrder(ctx) {
    const { args = {} } = ctx;
    const ref = String(args.order_id || args.reference || '').trim();
    const c = await resolveToolCustomer(ctx);
    const phone = contactOf(ctx);
    let jobs = await customerServiceOrders(c, { phone });
    // A reference the customer quotes may be an order placed under another number.
    if (ref && !jobs.some((j) => j.id === ref || j.reference?.toLowerCase() === ref.toLowerCase())) {
      const [all, web] = await Promise.all([listServiceOrders(), listOnlineOrders()]);
      jobs = [...all, ...web.map(onlineOrderAsJob)];
    }
    if (ref) return { c, job: jobs.find((j) => j.id === ref || j.reference?.toLowerCase() === ref.toLowerCase()) || null };
    return { c, job: jobs.find((j) => OPEN_STATUSES.has(j.status)) || jobs[0] || null };
  }

  register({
    name: 'water.order.status',
    description: 'Status of one order from the POS, by its reference (e.g. RF-20261205-0003) or the customer\'s latest open order.',
    mutating: false,
    args: { order_id: 'string', contact_number: 'phone' },
    async handler(ctx = {}) {
      try {
        const { c, job } = await findOrder(ctx);
        if (!job) return { ok: false, message: c ? 'No matching order found.' : NOT_FOUND.message, data: { found: false } };
        const v = serviceOrderView(job);
        return { ok: true, message: `${v.source === 'online' ? 'Online order' : 'Order'} ${v.reference} is ${v.status_label}${v.scheduled_for ? `, scheduled ${v.scheduled_for}${v.window ? ` ${v.window}` : ''}` : ''}.`, data: v };
      } catch (e) { return fail(e, 'Could not read the order'); }
    },
  });

  register({
    name: 'water.next_delivery',
    description: 'The customer\'s next delivery: an open delivery order from the POS, else the next run of their recurring delivery.',
    mutating: false,
    args: { contact_number: 'phone', customer_id: 'string' },
    required_args: [],
    async handler(ctx = {}) {
      try {
        const c = await resolveToolCustomer(ctx);
        if (!c) return NOT_FOUND;
        const open = (await customerServiceOrders(c, { open: true })).filter((j) => j.fulfillment === 'DELIVERY')
          .sort((a, b) => String(a.scheduledFor || '9999').localeCompare(String(b.scheduledFor || '9999')));
        if (open[0]) {
          const v = serviceOrderView(open[0]);
          return { ok: true, message: `Next delivery: ${v.reference}, ${v.status_label}${v.scheduled_for ? ` on ${v.scheduled_for}` : ''}.`, data: { source: 'order', ...v } };
        }
        const next = (await customerRecurring(c)).filter((r) => r.active).sort((a, b) => String(a.next_delivery_on).localeCompare(String(b.next_delivery_on)))[0];
        if (next) return { ok: true, message: `Next recurring delivery on ${next.next_delivery_on}${next.window ? ` ${next.window}` : ''}: ${next.qty} × ${next.product}.`, data: { source: 'recurring', ...next } };
        return { ok: true, message: 'No scheduled delivery.', data: null };
      } catch (e) { return fail(e, 'Could not read the deliveries'); }
    },
  });

  /** What the POS would charge: it computes the totals (prices, VAT, deposits) itself. */
  async function quoteOrder(ctx) {
    const { args = {} } = ctx;
    const qty = Math.max(1, Math.min(99, Math.round(Number(args.quantity ?? args.qty) || 1)));
    // No product in the slots: use the words of the customer's own message (ctx.text), so
    // "2 Cheese Sticks" is not quoted as the store's cheapest item.
    const named = args.size || args.product || args.query || productWordsFromMessage(ctx.text);
    const product = await pickRefillProduct({ productId: args.product_id, size: named });
    if (!product) {
      return { error: { ok: false, code: 'product_not_found', message: named
        ? `Nothing in the catalog matches "${named}". Ask the customer which item they want.`
        : 'No item was named. Ask the customer which item they want.' } };
    }
    const c = await resolveToolCustomer(ctx);
    const fulfillment = /pick ?up|kukunin|pickup/i.test(String(args.order_type || args.fulfillment || '')) ? 'PICKUP' : 'DELIVERY';
    const sale = {
      id: crypto.randomUUID(),
      clientCreatedAt: new Date().toISOString(),
      // A customer ordering by chat is an online order: nobody rings it up at a counter, so the
      // POS needs no cashier's open drawer for it (sales.service exempts ONLINE, as it does for
      // the storefront's online orders). It also gets the POS's Sold Out check for live orders.
      source: 'ONLINE',
      drawerSessionId: null,
      orderType: fulfillment === 'DELIVERY' ? 'DELIVERY' : 'TAKEOUT',
      lines: [{ id: crypto.randomUUID(), productId: product.product_id, name: product.name, qty, unitPriceCents: product.price_cents }],
      // Zero totals: the POS refuses them and answers with its own calculation (a quote; nothing is written).
      totals: { subtotalCents: 0, discountCents: 0, serviceChargeCents: 0, taxCents: 0, totalCents: 0 },
      payment: { method: 'CASH', tenderedCents: 0 },
      sendToKitchen: false,
    };
    let totals = null;
    try {
      await posPost('/sales', sale);
    } catch (e) {
      if (e instanceof PosError && e.status === 422 && e.details?.expected) totals = e.details.expected;
      else throw e;
    }
    if (!totals) return { error: { ok: false, message: 'The POS did not return a price for this order.' } };
    return { sale, product, qty, customer: c, fulfillment, totals };
  }

  register({
    name: 'water.order.quote',
    description: 'Price an order before placing it: the POS computes the total for a quantity of a refill product (no order is created).',
    mutating: false,
    args: { quantity: 'number', size: 'string', product_id: 'string', order_type: 'string' },
    required_args: [],
    async handler(ctx = {}) {
      try {
        const q = await quoteOrder(ctx);
        if (q.error) return q.error;
        return {
          ok: true,
          message: `${q.qty} × ${q.product.name} at ${q.product.price_display} = ${php(q.totals.totalCents)}${q.fulfillment === 'DELIVERY' ? ' (cash on delivery)' : ''}.`,
          data: {
            product: q.product.name, product_id: q.product.product_id, quantity: q.qty,
            unit_price_php: q.product.price_php, total_php: pesos(q.totals.totalCents), total_display: php(q.totals.totalCents),
            deposit_php: pesos(q.totals.depositCents), fulfillment: q.fulfillment,
          },
        };
      } catch (e) { return fail(e, 'Could not price the order'); }
    },
  });

  register({
    name: 'water.order.create',
    description: 'Place a refill order in the POS for the customer: delivery (cash on delivery) or pickup. Creates the sale and its refill job; the POS sets the price.',
    mutating: true,
    preview: 'water.order.quote',
    args: {
      contact_number: 'phone', quantity: 'number', size: 'string', product_id: 'string', order_type: 'string',
      address: 'string', schedule: 'string', notes: 'string', name: 'string',
    },
    required_args: ['quantity'],
    async handler(ctx = {}) {
      const { args = {}, session } = ctx;
      try {
        const q = await quoteOrder(ctx);
        if (q.error) return q.error;
        if (q.fulfillment === 'PICKUP') {
          return { ok: false, message: `Pickup orders are paid at the counter: ${q.qty} × ${q.product.name} is ${php(q.totals.totalCents)}.`, data: { fulfillment: 'PICKUP', total_php: pesos(q.totals.totalCents) } };
        }
        const c = q.customer;
        const phone = args.contact_number || args.phone || ctx.contactNumber || session?.contact_number;
        const name = String(args.name || c?.name || '').trim();
        if (!c && !name) {
          return { ok: false, message: 'I need the customer\'s name to add them to the store before placing the order.', data: { missing: ['name'] } };
        }
        const address = String(args.address || c?.address || '').trim();
        if (q.fulfillment === 'DELIVERY' && address.length < 5) {
          return { ok: false, message: 'I need the delivery address (house no., street, barangay).', data: { missing: ['address'] } };
        }
        const newCustomer = c ? null : { id: crypto.randomUUID(), name, phone: posPhone(phone), note: 'Added by the Alayon AI assistant' };
        const customerId = c?.id || newCustomer.id;
        const containers = (await posGet('/water/containers').catch(() => [])) || [];
        const container = containers.find((x) => q.product.name.toLowerCase().includes(String(x.name).toLowerCase().replace(/ gallon$/, ''))) || null;
        const total = q.totals.totalCents;
        const scheduledFor = parseSchedule(args.schedule);
        const sale = {
          ...q.sale,
          id: crypto.randomUUID(),
          clientCreatedAt: new Date().toISOString(),
          totals: {
            subtotalCents: q.totals.subtotalCents, discountCents: q.totals.discountCents,
            serviceChargeCents: q.totals.serviceChargeCents, taxCents: q.totals.taxCents, totalCents: total,
            depositCents: q.totals.depositCents || 0, lessVatCents: q.totals.lessVatCents || 0, vatExemptCents: q.totals.vatExemptCents || 0,
          },
          // Delivery: cash on delivery (the rider collects the whole total). Pickup: paid at the counter.
          payment: { method: 'CASH', tenderedCents: q.fulfillment === 'DELIVERY' ? 0 : total },
          customerId,
          ...(newCustomer ? { newCustomer } : {}),
          customerName: name,
          note: String(args.notes || 'Order taken by the Alayon AI assistant').slice(0, 300),
          serviceOrder: {
            kind: 'REFILL',
            customerName: name,
            customerPhone: posPhone(phone),
            customerId,
            fulfillment: q.fulfillment,
            address: q.fulfillment === 'DELIVERY' ? address.slice(0, 300) : '',
            qty: q.qty,
            containersOut: q.qty,
            containersIn: q.qty,
            containerItemId: container?.id || null,
            amountDueCents: q.fulfillment === 'DELIVERY' ? total : 0,
            note: String(args.notes || '').slice(0, 300),
            ...(scheduledFor && scheduledFor >= todayIso() ? { scheduledFor } : {}),
          },
        };
        const created = await posPost('/sales', sale);
        invalidate('customers');
        // POST /sales answers { sale: { ..., job: { id, reference } }, duplicate }.
        const posSale = created?.sale || created || {};
        const job = posSale.job || null;
        const ref = job?.reference || posSale.receiptNo || posSale.id;
        return {
          ok: true,
          message: `Order ${ref} placed: ${q.qty} × ${q.product.name}, total ${php(total)} cash on delivery${scheduledFor ? ` on ${scheduledFor}` : ''}.`,
          data: {
            order_id: job?.id || null, reference: ref, sale_id: posSale.id || sale.id,
            product: q.product.name, quantity: q.qty, total_php: pesos(total), total_display: php(total),
            payment: 'cash on delivery', address, scheduled_for: scheduledFor, customer_added: !!newCustomer,
          },
        };
      } catch (e) { return fail(e, 'Could not place the order'); }
    },
  });

  // Read-only: which order a cancel would act on, and whether the POS still allows it.
  register({
    name: 'water.order.cancel.check',
    description: 'Check which of the customer orders can still be cancelled (queued) before asking them to confirm a cancel.',
    mutating: false,
    args: { order_id: 'string', contact_number: 'phone' },
    required_args: [],
    async handler(ctx = {}) {
      try {
        const { c, job } = await findOrder(ctx);
        if (!job) return { ok: false, message: c ? 'This customer has no order to cancel.' : NOT_FOUND.message };
        const view = serviceOrderView(job);
        if (!view.cancellable) {
          return { ok: false, message: `No order to cancel: the latest order ${job.reference} is already ${view.status_label}.`, data: view };
        }
        return { ok: true, message: `Order ${job.reference} (${view.status_label}${view.scheduled_for ? `, ${view.scheduled_for}` : ''}) can be cancelled.`, data: view };
      } catch (e) { return fail(e, 'Could not check the order'); }
    },
  });

  register({
    name: 'water.order.cancel',
    description: 'Cancel the customer\'s order in the POS while it is still queued (not yet filled or out for delivery).',
    mutating: true,
    preview: 'water.order.cancel.check',
    args: { order_id: 'string', contact_number: 'phone' },
    required_args: [],
    async handler(ctx = {}) {
      try {
        const { c, job } = await findOrder(ctx);
        if (!job) return { ok: false, message: c ? 'No matching order found.' : NOT_FOUND.message };
        if (!serviceOrderView(job).cancellable) {
          return { ok: false, message: `Order ${job.reference} is already ${serviceOrderView(job).status_label}; staff will need to handle it.`, data: serviceOrderView(job) };
        }
        if (job.source === 'online') {
          const updated = await posPatch(`/online-orders/${job.id}/status`, { status: 'CANCELLED' });
          invalidate();
          return { ok: true, message: `Online order ${job.reference} cancelled.`, data: serviceOrderView(updated ? onlineOrderAsJob(updated) : { ...job, status: 'CANCELLED' }) };
        }
        const updated = await posPatch(`/service-orders/${job.id}/status`, { status: 'CANCELLED' });
        return { ok: true, message: `Order ${job.reference} cancelled.`, data: serviceOrderView(updated || { ...job, status: 'CANCELLED' }) };
      } catch (e) { return fail(e, 'Could not cancel the order'); }
    },
  });

  /* ── Stock and reports (staff) ─────────────────────────────── */

  const stockTool = (name, description) => register({
    name,
    description,
    mutating: false,
    args: { product_id: 'string' },
    required_args: [],
    async handler({ args = {} } = {}) {
      try {
        const [containers, inv] = await Promise.all([posGet('/water/containers').catch(() => []), posGet('/inventory')]);
        const products = (inv?.products || []).filter((p) => p.trackStock && !p.deletedAt && (!args.product_id || p.id === args.product_id))
          .map((p) => ({ product_id: p.id, name: p.name, stock: p.stock, low: p.stock <= (p.lowStockThreshold ?? 0), unit: p.unit }));
        return {
          ok: true,
          message: [
            ...(containers || []).map((x) => `${x.name}: ${x.stock} in store`),
            ...products.slice(0, 6).map((p) => `${p.name}: ${p.stock}`),
          ].join('; ') || 'No tracked stock.',
          data: { containers: (containers || []).map((x) => ({ id: x.id, name: x.name, in_store: x.stock, replacement_php: pesos(x.replacementCents) })), products },
        };
      } catch (e) { return fail(e, 'Could not read the stock'); }
    },
  });
  stockTool('water.inventory', 'Containers in the store and tracked product stock from the POS.');
  stockTool('inventory.snapshot', 'Current stock per tracked product and containers in the store (POS).');

  register({
    name: 'report.dashboard.summary',
    description: 'Staff only. Sales summary from the POS for a date range (default today): sales, transactions, average basket, top products, payments by method.',
    mutating: false,
    admin_only: true,
    args: { from: 'string', to: 'string' },
    async handler({ args = {} } = {}) {
      try {
        const toIso = (d, end) => {
          if (!d) return null;
          const t = Date.parse(/T/.test(d) ? d : `${d}T${end ? '23:59:59.999' : '00:00:00.000'}+08:00`);
          return Number.isFinite(t) ? new Date(t).toISOString() : null;
        };
        const from = toIso(args.from), to = toIso(args.to || args.from, true);
        const qs = [from && `from=${encodeURIComponent(from)}`, to && `to=${encodeURIComponent(to)}`].filter(Boolean).join('&');
        const d = await posGet(`/dashboard/summary${qs ? `?${qs}` : ''}`);
        const k = d?.kpis || {};
        return {
          ok: true,
          message: `Sales ${php(k.salesCents)} from ${k.transactions || 0} transaction(s); average ${php(k.avgBasketCents)}.`,
          data: {
            range: d?.range || null,
            sales_php: pesos(k.salesCents), transactions: k.transactions || 0, avg_basket_php: pesos(k.avgBasketCents),
            items_sold: k.itemsSold || 0, refunds_php: pesos(k.refundsCents), gross_profit_php: pesos(k.grossProfitCents),
            pending_online_orders: k.pendingOnlineOrders || 0, low_stock: k.lowStockCount || 0,
            top_products: (d?.topProducts || []).slice(0, 5).map((p) => ({ name: p.name, qty: p.qty, sales_php: pesos(p.salesCents) })),
            payments: (d?.payments || []).map((p) => ({ method: p.method, amount_php: pesos(p.amountCents ?? p.salesCents) })),
          },
        };
      } catch (e) { return fail(e, 'Could not read the sales summary'); }
    },
  });
};
