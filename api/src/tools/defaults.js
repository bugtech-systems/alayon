// src/tools/defaults.js
// Alayon Studio default tools: what the agent can read and do in a store, through the Alayon
// POS API (src/pos/client.js). The POS stays the only source of truth for customers, prices,
// orders, balances, staff and stock, and its permissions and business rules apply to every call.
//
// Every store gets the generic tools. A tool with `business_types` is offered only to stores of
// those POS business types (tools/index.js filters by the open store's type, ADR 0003).
// `endpoints` names the POS routes a tool calls; docs/pos-api-endpoints.md lists them all.
//
// Write tools need the customer's confirmation first. A write tool may name a read-only
// `preview` tool, which the agent runs while it waits for "yes" so the question carries the
// POS's own total or order reference.
'use strict';

import crypto from 'node:crypto';
import { posGet, posPost, posPatch, posStore, invalidate, PosError, businessTypeForTenant } from '../pos/client.js';
import {
  php, pesos, toCents, phoneKey, posPhone,
  listCustomers, resolveToolCustomer, customerView,
  getCatalog, matchProducts, pickProduct, productWordsFromMessage,
  customerServiceOrders, serviceOrderView, listServiceOrders, listOnlineOrders, onlineOrderAsJob, OPEN_STATUSES,
  customerRecurring, saleAsJob,
} from '../pos/data.js';

/* ── Business types (POS BusinessType) ─────────────────────────── */

export const BUSINESS_TYPES = ['RETAIL', 'PHARMACY', 'RESTAURANT', 'WATER_REFILLING', 'LPG_REFILLING', 'LAUNDRY', 'WHOLESALE', 'SERVICES'];
const REFILLING = ['WATER_REFILLING', 'LPG_REFILLING'];
/** Stores that sell items for delivery as one sale. A laundry takes jobs, not item orders. */
const ITEM_ORDERS = BUSINESS_TYPES.filter((t) => t !== 'LAUNDRY');
const isRefilling = () => REFILLING.includes(businessTypeForTenant());

/**
 * Old tool names and the default tool that replaced each. Migration m015 rewrites stored
 * intents and procedures with it; null means the tool was removed with no replacement.
 */
export const RENAMED_TOOLS = {
  'pos.store.info': 'store_information',
  'water.products.list': 'product_informations',
  'product.inquiry': 'product_informations',
  'customer.search': 'customers_lists',
  'customer.profile': 'customer_profile',
  'customer.create': 'customer_create',
  'account.summary': 'customer_account',
  'payment.history': 'customer_statement',
  'payment.record': 'payment_record',
  'water.orders.list': 'order_history',
  'order.history': 'order_history',
  'water.order.status': 'order_status',
  'water.next_delivery': 'next_delivery',
  'water.order.quote': 'order_quote',
  'water.order.create': 'order_create',
  'order.create': 'order_create',
  'water.order.cancel.check': 'order_cancel_check',
  'water.order.cancel': 'order_cancel',
  'water.profile.get': 'recurring_deliveries',
  'water.profile.summary': 'recurring_deliveries',
  'water_profile.get': 'recurring_deliveries',
  'container.status': 'container_balance',
  'galoan.status': 'container_balance',
  'water.inventory': 'inventory_levels',
  'inventory.snapshot': 'inventory_levels',
  'report.dashboard.summary': 'sales_summary',
  // Alayon Water tools over the AI database's old business tables, and its SMS opt-in and referrals.
  'water.order.update': null, 'water.orders.stats': null, 'water_profile.update': null,
  'customer.update': null, 'customer.address.save': null, 'order.update_status': null,
  'inventory.adjust': null, 'jug_movement.history': null,
  'report.customers.summary': null, 'report.orders.summary': null, 'report.payments.summary': null,
  'report.water_profiles.summary': null,
  'subscription.create': null, 'subscription.stop': null, 'subscription.status': null, 'subscription.terms': null,
  'referral.create': null, 'referral.list': null,
};

/* ── Shared helpers ────────────────────────────────────────────── */

const NOT_FOUND = {
  ok: false,
  message: 'Wala pa po kayong account sa tindahan sa numerong ito. Hindi ko po mahanap ang customer record.',
  data: { found: false },
};

/** Turns a POS refusal into a tool result the composer can explain (never a crash). */
function fail(e, what) {
  if (e instanceof PosError) {
    const denied = e.status === 403;
    return {
      ok: false,
      message: denied ? `${what}: the assistant's POS account is not allowed to do this.` : `${what}: ${e.message}`,
      data: { pos_error: e.code, status: e.status, details: e.details ?? null },
    };
  }
  throw e;
}

const todayIso = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
const clamp = (n, lo, hi, dflt) => Math.min(Math.max(Math.round(Number(n)) || dflt, lo), hi);
const truthy = (v) => v === true || ['true', 'yes', 'oo', '1'].includes(String(v ?? '').toLowerCase());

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

/** A date or YYYY-MM-DD as the start (or end) of that Manila day, in ISO. */
function manilaIso(d, end = false) {
  if (!d) return null;
  const t = Date.parse(/T/.test(d) ? d : `${d}T${end ? '23:59:59.999' : '00:00:00.000'}+08:00`);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

const contactOf = (ctx = {}) => ctx.args?.contact_number || ctx.args?.phone || ctx.contactNumber || ctx.session?.contact_number || null;

/** The unit price for a quantity: the best price tier the quantity reaches, else the list price. */
export function tierPrice(product, qty) {
  const tier = [...(product.price_tiers || [])].filter((t) => qty >= t.min_qty).sort((a, b) => b.min_qty - a.min_qty)[0];
  return tier ? { unit_price_cents: tier.unit_price_cents, min_qty: tier.min_qty } : { unit_price_cents: product.price_cents, min_qty: 1 };
}

/* ── Orders: the one place that knows how each business type takes an order ─────────── */

async function listOrders(ctx = {}) {
  const { args = {} } = ctx;
  const c = await resolveToolCustomer(ctx);
  const status = String(args.status || 'all').toLowerCase();
  let jobs = await customerServiceOrders(c, { phone: contactOf(ctx), sales: true });
  if (!c && !jobs.length) return NOT_FOUND;
  if (['pending', 'processing', 'open', 'active'].includes(status)) jobs = jobs.filter((j) => OPEN_STATUSES.has(j.status));
  else if (['completed', 'delivered', 'done'].includes(status)) jobs = jobs.filter((j) => ['DELIVERED', 'CLAIMED', 'COMPLETED'].includes(j.status));
  else if (status === 'cancelled') jobs = jobs.filter((j) => ['CANCELLED', 'VOIDED'].includes(j.status));
  else if (status === 'out_for_delivery') jobs = jobs.filter((j) => j.status === 'OUT_FOR_DELIVERY');
  const counts = {};
  for (const j of jobs) counts[j.status] = (counts[j.status] || 0) + 1;
  const recent = jobs.slice(0, clamp(args.limit, 1, 20, 5)).map(serviceOrderView);
  return {
    ok: true,
    message: jobs.length
      ? `${c?.name || 'This customer'} has ${jobs.length} order(s); latest ${recent[0].reference}${recent[0].source === 'online' ? ' (online order)' : ''} is ${recent[0].status_label}.`
      : `${c?.name || 'This customer'} has no orders${status !== 'all' ? ` with status ${status}` : ''}.`,
    data: { customer_id: c?.id || null, name: c?.name || jobs[0]?.customerName || null, total: jobs.length, by_status: counts, orders: recent },
  };
}

async function findOrder(ctx) {
  const { args = {} } = ctx;
  const ref = String(args.order_id || args.reference || '').trim();
  const c = await resolveToolCustomer(ctx);
  const same = (j) => j.id === ref || j.reference?.toLowerCase() === ref.toLowerCase();
  let jobs = await customerServiceOrders(c, { phone: contactOf(ctx), sales: !!ref });
  // A reference the customer quotes may be an order placed under another number, or a receipt.
  if (ref && !jobs.some(same)) {
    const [all, web, sales] = await Promise.all([
      listServiceOrders(), listOnlineOrders(),
      posGet(`/sales?pageSize=20&q=${encodeURIComponent(ref)}`).catch(() => []),
    ]);
    jobs = [...all, ...web.map(onlineOrderAsJob), ...(Array.isArray(sales) ? sales : []).filter((s) => !s.job).map(saleAsJob)];
  }
  if (ref) return { c, job: jobs.find(same) || null };
  return { c, job: jobs.find((j) => OPEN_STATUSES.has(j.status)) || jobs[0] || null };
}

/** What the POS would charge: it computes the totals (prices, VAT, deposits) itself. */
async function quoteOrder(ctx) {
  const { args = {} } = ctx;
  const qty = clamp(args.quantity ?? args.qty, 1, 999, 1);
  // No product in the slots: use the words of the customer's own message (ctx.text), so
  // "2 Cheese Sticks" is not quoted as the store's cheapest item.
  const named = args.item || args.size || args.product || args.query || productWordsFromMessage(ctx.text);
  const { products } = await getCatalog();
  const product = pickProduct(products, { productId: args.product_id, size: named });
  if (!product) {
    return { error: { ok: false, code: 'product_not_found', message: named
      ? `Nothing in the catalog matches "${named}". Ask the customer which item they want.`
      : 'No item was named. Ask the customer which item they want.' } };
  }
  const c = await resolveToolCustomer(ctx);
  const fulfillment = /pick ?up|kukunin|pickup|takeout|take out/i.test(String(args.order_type || args.fulfillment || '')) ? 'PICKUP' : 'DELIVERY';
  const sale = {
    id: crypto.randomUUID(),
    clientCreatedAt: new Date().toISOString(),
    // A customer ordering by chat is an online order: nobody rings it up at a counter, so the
    // POS needs no cashier's open drawer for it (as for the storefront's online orders). It also
    // gets the POS's Sold Out check for live orders.
    source: 'ONLINE',
    drawerSessionId: null,
    orderType: fulfillment === 'DELIVERY' ? 'DELIVERY' : 'TAKEOUT',
    lines: [{ id: crypto.randomUUID(), productId: product.product_id, name: product.name, qty, unitPriceCents: tierPrice(product, qty).unit_price_cents }],
    // Zero totals: the POS refuses them and answers with its own calculation (a quote; nothing is written).
    totals: { subtotalCents: 0, discountCents: 0, serviceChargeCents: 0, taxCents: 0, totalCents: 0 },
    payment: { method: 'CASH', tenderedCents: 0 },
    sendToKitchen: businessTypeForTenant() === 'RESTAURANT',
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

/**
 * The part of a delivery sale that says how the store fulfils it. A refilling store's order is a
 * refill job (containers out and back); every other store's is a delivery address on the sale.
 */
async function fulfilmentFor(q, { name, phone, customerId, address, notes, scheduledFor }) {
  if (!isRefilling()) {
    return {
      delivery: q.fulfillment === 'DELIVERY'
        ? { line: address.slice(0, 200), contactPhone: posPhone(phone).slice(0, 30), note: notes.slice(0, 200) }
        : undefined,
    };
  }
  const containers = (await posGet('/water/containers').catch(() => [])) || [];
  const container = containers.find((x) => q.product.name.toLowerCase().includes(String(x.name).toLowerCase().replace(/ gallon$/, ''))) || null;
  return {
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
      amountDueCents: q.fulfillment === 'DELIVERY' ? q.totals.totalCents : 0,
      note: notes.slice(0, 300),
      ...(scheduledFor && scheduledFor >= todayIso() ? { scheduledFor } : {}),
    },
  };
}

/* ── The default tools ─────────────────────────────────────────── */

const customerArgs = { customer_id: 'string', contact_number: 'phone' };

export const DEFAULT_TOOLS = [
  /* Store */
  {
    name: 'store_information',
    description: 'The store this assistant serves: name, business type, address, contact number and the payment methods it accepts (Cash, GCash, Maya, Card, ...) with account names and numbers.',
    endpoints: ['GET /merchant/me', 'GET /payment-methods'],
    args: {},
    async handler() {
      try {
        const [me, methods, session] = await Promise.all([
          posGet('/merchant/me').catch(() => null), posGet('/payment-methods'), posStore(),
        ]);
        const store = me || session.merchant || {};
        const settings = store.settings || {};
        const active = (methods || []).filter((m) => m.isActive && !m.deletedAt);
        return {
          ok: true,
          message: `${store.name || 'The store'} accepts ${active.map((m) => m.name).join(', ') || 'cash'}.`,
          data: {
            store: { name: store.name || null, slug: store.slug || null, business_type: store.businessType || null },
            address: typeof settings.address === 'string' ? settings.address || null : null,
            phone: settings.phone || null,
            email: settings.email || null,
            payment_methods: active.map((m) => ({ name: m.name, kind: m.kind, account_name: m.accountName || null, account_number: m.accountNumber || null })),
          },
        };
      } catch (e) { return fail(e, 'Could not read the store details'); }
    },
  },

  /* Products */
  {
    name: 'product_informations',
    description: 'Search the store\'s products by words, category or id and return current POS prices, quantity prices, stock and sold-out state. Empty query lists the catalog.',
    endpoints: ['GET /catalog'],
    args: { query: 'string', product_id: 'string', category: 'string', include_sold_out: 'boolean' },
    required_args: [],
    async handler({ args = {} } = {}) {
      try {
        const { products, categories } = await getCatalog();
        let rows = args.product_id ? products.filter((p) => p.product_id === args.product_id) : matchProducts(products, args.query || '');
        if (args.category) rows = rows.filter((p) => String(p.category || '').toLowerCase().includes(String(args.category).toLowerCase()));
        if (!truthy(args.include_sold_out) && !args.product_id) rows = rows.filter((p) => !p.sold_out);
        if (!rows.length) return { ok: true, message: 'No product matches that.', data: { products: [], query: args.query || null, categories } };
        return {
          ok: true,
          message: rows.slice(0, 8).map((p) => `${p.name}: ${p.price_display}${p.sold_out ? ' (sold out)' : ''}`).join('; '),
          data: { products: rows.slice(0, 20), total: rows.length, categories, currency: 'PHP' },
        };
      } catch (e) { return fail(e, 'Could not read the catalog'); }
    },
  },
  {
    name: 'bulk_pricing',
    description: 'Quantity (wholesale) price of one product: the POS price tier the quantity reaches and the line total before VAT and discounts.',
    business_types: ['WHOLESALE', 'RETAIL'],
    endpoints: ['GET /catalog'],
    args: { query: 'string', product_id: 'string', quantity: 'number' },
    required_args: ['quantity'],
    async handler({ args = {} } = {}) {
      try {
        const { products } = await getCatalog();
        const product = args.product_id ? products.find((p) => p.product_id === args.product_id) : matchProducts(products, args.query || '')[0];
        if (!product) return { ok: false, message: 'No product matches that. Ask which item.', data: { found: false } };
        const qty = clamp(args.quantity, 1, 99999, 1);
        const tier = tierPrice(product, qty);
        return {
          ok: true,
          message: `${qty} × ${product.name} at ${php(tier.unit_price_cents)} each = ${php(tier.unit_price_cents * qty)}.`,
          data: {
            product: product.name, product_id: product.product_id, quantity: qty,
            unit_price_php: pesos(tier.unit_price_cents), line_total_php: pesos(tier.unit_price_cents * qty),
            tier_min_qty: tier.min_qty, price_tiers: product.price_tiers,
          },
        };
      } catch (e) { return fail(e, 'Could not price the quantity'); }
    },
  },
  {
    name: 'laundry_price_list',
    description: 'The laundry price list from the POS: each service (wash, dry, fold, iron, dry clean) per cloth type, normal and express rates.',
    business_types: ['LAUNDRY'],
    endpoints: ['GET /laundry/price-list'],
    args: { service: 'string', item: 'string' },
    required_args: [],
    async handler({ args = {} } = {}) {
      try {
        const rows = ((await posGet('/laundry/price-list')) || [])
          .filter((r) => !args.service || r.service === String(args.service).toUpperCase().replace(/\s+/g, '_'))
          .filter((r) => !args.item || r.item.toLowerCase().includes(String(args.item).toLowerCase()))
          .map((r) => ({ service: r.service, item: r.item, normal_php: pesos(r.normalCents), express_php: pesos(r.expressCents), normal_display: php(r.normalCents), product_id: r.productId }));
        return {
          ok: true,
          message: rows.length ? rows.slice(0, 8).map((r) => `${r.item} ${r.service.toLowerCase().replace('_', ' ')}: ${r.normal_display}`).join('; ') : 'No matching price.',
          data: { prices: rows.slice(0, 40), total: rows.length, currency: 'PHP' },
        };
      } catch (e) { return fail(e, 'Could not read the price list'); }
    },
  },
  {
    name: 'inventory_levels',
    description: 'Staff only. Stock on hand from the POS: tracked products (low-stock flags), supplies and containers, and batches close to expiry.',
    endpoints: ['GET /inventory', 'GET /water/containers'],
    admin_only: true,
    args: { query: 'string', low_only: 'boolean' },
    required_args: [],
    async handler({ args = {} } = {}) {
      try {
        const [inv, containers] = await Promise.all([
          posGet('/inventory'),
          isRefilling() ? posGet('/water/containers').catch(() => []) : Promise.resolve([]),
        ]);
        const words = String(args.query || '').toLowerCase();
        let products = (inv?.products || []).filter((p) => p.trackStock && !p.deletedAt)
          .map((p) => ({ product_id: p.id, name: p.name, stock: p.stock, unit: p.unit, low: p.stock <= (p.lowStockThreshold ?? 0) }));
        let items = (inv?.inventoryItems || []).filter((i) => !i.deletedAt)
          .map((i) => ({ item_id: i.id, name: i.name, stock: i.stock, unit: i.unit, low: i.stock <= (i.threshold ?? 0), is_container: !!i.isContainer }));
        if (words) { products = products.filter((p) => p.name.toLowerCase().includes(words)); items = items.filter((i) => i.name.toLowerCase().includes(words)); }
        if (truthy(args.low_only)) { products = products.filter((p) => p.low); items = items.filter((i) => i.low); }
        const soon = Date.now() + 30 * 86_400_000;
        const expiring = (inv?.batches || []).filter((b) => !b.discardedAt && b.remainingQty > 0 && b.expiresAt && Date.parse(b.expiresAt) <= soon)
          .map((b) => ({ product_id: b.productId, batch_no: b.batchNo, remaining: b.remainingQty, expires_at: b.expiresAt }));
        return {
          ok: true,
          message: [...products, ...items].slice(0, 8).map((x) => `${x.name}: ${x.stock}${x.low ? ' (low)' : ''}`).join('; ') || 'No tracked stock.',
          data: {
            products: products.slice(0, 40), items: items.slice(0, 40), expiring_batches: expiring.slice(0, 20),
            containers: (containers || []).map((x) => ({ id: x.id, name: x.name, in_store: x.stock, replacement_php: pesos(x.replacementCents) })),
          },
        };
      } catch (e) { return fail(e, 'Could not read the stock'); }
    },
  },

  /* Customers */
  {
    name: 'customers_lists',
    description: 'Staff only. List or search the store\'s customers in the POS by name, phone or address, with balances; set owing to list only those with a balance.',
    endpoints: ['GET /customers'],
    admin_only: true,
    args: { query: 'string', owing: 'boolean', limit: 'number' },
    required_args: [],
    async handler({ args = {} } = {}) {
      try {
        const q = String(args.query || '').trim().toLowerCase();
        const key = phoneKey(q);
        let rows = (await listCustomers()).filter((c) => !c.deletedAt);
        if (q) {
          rows = rows.filter((c) => (key && key.length >= 7 && phoneKey(c.phone)?.includes(key))
            || c.name.toLowerCase().includes(q) || (c.address || '').toLowerCase().includes(q));
        }
        if (truthy(args.owing)) rows = rows.filter((c) => (c.balanceCents || 0) > 0);
        const limit = clamp(args.limit, 1, 50, 10);
        return { ok: true, message: `${rows.length} customer(s) found.`, data: { total: rows.length, customers: rows.slice(0, limit).map(customerView) } };
      } catch (e) { return fail(e, 'Could not list the customers'); }
    },
  },
  {
    name: 'customer_profile',
    description: 'A customer\'s POS profile: name, phone, addresses, balance owed, credit limit, recent orders, and for refilling stores the containers held and recurring deliveries.',
    endpoints: ['GET /customers', 'GET /customers/:id', 'GET /service-orders', 'GET /online-orders', 'GET /water/subscriptions'],
    args: customerArgs,
    required_args: [],
    async handler(ctx = {}) {
      try {
        const c = await resolveToolCustomer(ctx);
        if (!c) return NOT_FOUND;
        const [recurring, jobs] = await Promise.all([
          isRefilling() ? customerRecurring(c).catch(() => []) : Promise.resolve([]),
          customerServiceOrders(c, { sales: true }),
        ]);
        return {
          ok: true,
          message: `${c.name}: balance ${php(c.balanceCents)}${isRefilling() ? `, ${c.bottlesHeld ?? 0} container(s) held` : ''}.`,
          data: { ...customerView(c), ...(isRefilling() ? { recurring_deliveries: recurring } : {}), recent_orders: jobs.slice(0, 5).map(serviceOrderView) },
        };
      } catch (e) { return fail(e, 'Could not read the customer'); }
    },
  },
  {
    name: 'customer_account',
    description: 'Factual account summary from the POS: balance owed, open orders and last order; for refilling stores also containers held, deposits and recurring deliveries.',
    endpoints: ['GET /customers', 'GET /service-orders', 'GET /online-orders', 'GET /water/subscriptions'],
    args: customerArgs,
    required_args: [],
    async handler(ctx = {}) {
      try {
        const c = await resolveToolCustomer(ctx);
        if (!c) return NOT_FOUND;
        const refill = isRefilling();
        const [recurring, jobs] = await Promise.all([
          refill ? customerRecurring(c).catch(() => []) : Promise.resolve([]),
          customerServiceOrders(c, { sales: true }),
        ]);
        const open = jobs.filter((j) => OPEN_STATUSES.has(j.status));
        const active = recurring.filter((r) => r.active).length;
        const parts = [
          `Balance ${php(c.balanceCents)}${c.balanceCents > 0 ? ' owed' : c.balanceCents < 0 ? ' paid ahead' : ''}`,
          refill ? `${c.bottlesHeld ?? 0} container(s) held` : null,
          refill && c.depositsHeldCents ? `deposits ${php(c.depositsHeldCents)}` : null,
          `${open.length} open order(s)`,
          active ? `${active} recurring delivery(ies)` : null,
        ].filter(Boolean);
        return {
          ok: true,
          message: `${c.name}: ${parts.join(', ')}.`,
          data: {
            ...customerView(c),
            open_orders: open.map(serviceOrderView),
            last_order: jobs[0] ? serviceOrderView(jobs[0]) : null,
            ...(refill ? { recurring_deliveries: recurring } : {}),
          },
        };
      } catch (e) { return fail(e, 'Could not read the account'); }
    },
  },
  {
    name: 'customer_statement',
    description: 'The customer\'s account statement from the POS: recent charges, payments and returns, and what they owe.',
    endpoints: ['GET /customers', 'GET /customers/:id/statement'],
    args: { ...customerArgs, limit: 'number' },
    required_args: [],
    async handler(ctx = {}) {
      try {
        const c = await resolveToolCustomer(ctx);
        if (!c) return NOT_FOUND;
        const st = await posGet(`/customers/${c.id}/statement`);
        const entries = (st?.entries || []).slice(-clamp(ctx.args?.limit, 1, 50, 10)).reverse().map((e) => ({
          kind: e.kind, at: e.at, reference: e.reference,
          charge_php: pesos(e.chargeCents), payment_php: pesos(e.paymentCents ?? e.creditCents ?? 0),
        }));
        const balance = st?.aging?.balanceCents ?? c.balanceCents;
        return {
          ok: true,
          message: `Balance ${php(balance)}; ${entries.length} recent entr${entries.length === 1 ? 'y' : 'ies'}.`,
          data: { customer_id: c.id, name: c.name, balance_php: pesos(balance), entries },
        };
      } catch (e) { return fail(e, 'Could not read the statement'); }
    },
  },
  {
    name: 'customer_create',
    description: 'Add a new store customer in the POS (name, phone, optional one-line address).',
    mutating: true,
    endpoints: ['GET /customers', 'POST /customers'],
    args: { name: 'string', phone: 'phone', contact_number: 'phone', address: 'string', note: 'string' },
    required_args: ['name', 'phone'],
    async handler({ args = {}, session } = {}) {
      const name = String(args.name || '').trim();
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
  },
  {
    name: 'payment_record',
    description: 'Record a payment the customer made on their account (cash, GCash, Maya, QR Ph, card) in the POS.',
    mutating: true,
    endpoints: ['GET /customers', 'POST /customers/:id/payments'],
    args: { contact_number: 'phone', amount: 'number', method: 'string', reference: 'string' },
    required_args: ['amount'],
    async handler(ctx = {}) {
      const { args = {} } = ctx;
      const amountCents = toCents(args.amount);
      if (amountCents <= 0) return { ok: false, message: 'Enter the amount paid.' };
      const method = String(args.method || 'CASH').toUpperCase().replace(/[^A-Z_]/g, '');
      const METHODS = { CASH: 'CASH', GCASH: 'GCASH', MAYA: 'MAYA', PAYMAYA: 'MAYA', QRPH: 'QRPH', QR: 'QRPH', CARD: 'CARD', GRABPAY: 'GRABPAY' };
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
  },

  /* Orders */
  {
    name: 'order_history',
    description: 'The customer\'s recent orders from the POS (jobs, online orders and delivery sales) with a status summary. Use for "what are my orders", "may pending ba ako". status: open, completed, cancelled, out_for_delivery or all.',
    endpoints: ['GET /customers', 'GET /service-orders', 'GET /online-orders', 'GET /sales'],
    args: { ...customerArgs, status: 'string', limit: 'number' },
    required_args: [],
    async handler(ctx) { try { return await listOrders(ctx); } catch (e) { return fail(e, 'Could not list the orders'); } },
  },
  {
    name: 'order_status',
    description: 'Status of one order from the POS, by its reference or receipt number (e.g. RF-20261205-0003), or the customer\'s latest open order.',
    endpoints: ['GET /service-orders', 'GET /online-orders', 'GET /sales'],
    args: { order_id: 'string', contact_number: 'phone' },
    required_args: [],
    async handler(ctx = {}) {
      try {
        const { c, job } = await findOrder(ctx);
        if (!job) return { ok: false, message: c ? 'No matching order found.' : NOT_FOUND.message, data: { found: false } };
        const v = serviceOrderView(job);
        return { ok: true, message: `${v.source === 'online' ? 'Online order' : 'Order'} ${v.reference} is ${v.status_label}${v.scheduled_for ? `, scheduled ${v.scheduled_for}${v.window ? ` ${v.window}` : ''}` : ''}.`, data: v };
      } catch (e) { return fail(e, 'Could not read the order'); }
    },
  },
  {
    name: 'order_quote',
    description: 'Price an order before placing it: the POS computes the total for a quantity of one catalog item (no order is created).',
    business_types: ITEM_ORDERS,
    endpoints: ['GET /catalog', 'POST /sales (quote, nothing is written)'],
    args: { quantity: 'number', item: 'string', product_id: 'string', order_type: 'string' },
    required_args: [],
    async handler(ctx = {}) {
      try {
        const q = await quoteOrder(ctx);
        if (q.error) return q.error;
        return {
          ok: true,
          message: `${q.qty} × ${q.product.name} = ${php(q.totals.totalCents)}${q.fulfillment === 'DELIVERY' ? ' (cash on delivery)' : ''}.`,
          data: {
            product: q.product.name, product_id: q.product.product_id, quantity: q.qty,
            unit_price_php: pesos(q.sale.lines[0].unitPriceCents), total_php: pesos(q.totals.totalCents), total_display: php(q.totals.totalCents),
            deposit_php: pesos(q.totals.depositCents), fulfillment: q.fulfillment,
          },
        };
      } catch (e) { return fail(e, 'Could not price the order'); }
    },
  },
  {
    name: 'order_create',
    description: 'Place a delivery order in the POS for the customer, cash on delivery; the POS sets the price. A refilling store\'s order becomes a refill job; other stores\' a delivery sale.',
    business_types: ITEM_ORDERS,
    mutating: true,
    preview: 'order_quote',
    endpoints: ['GET /catalog', 'GET /customers', 'GET /water/containers', 'POST /sales'],
    args: {
      contact_number: 'phone', quantity: 'number', item: 'string', product_id: 'string', order_type: 'string',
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
        if (address.length < 5) {
          return { ok: false, message: 'I need the delivery address (house no., street, barangay).', data: { missing: ['address'] } };
        }
        const newCustomer = c ? null : { id: crypto.randomUUID(), name, phone: posPhone(phone), note: 'Added by the Alayon AI assistant' };
        const customerId = c?.id || newCustomer.id;
        const total = q.totals.totalCents;
        const scheduledFor = parseSchedule(args.schedule);
        const notes = String(args.notes || '');
        const sale = {
          ...q.sale,
          id: crypto.randomUUID(),
          clientCreatedAt: new Date().toISOString(),
          totals: {
            subtotalCents: q.totals.subtotalCents, discountCents: q.totals.discountCents,
            serviceChargeCents: q.totals.serviceChargeCents, taxCents: q.totals.taxCents, totalCents: total,
            depositCents: q.totals.depositCents || 0, lessVatCents: q.totals.lessVatCents || 0, vatExemptCents: q.totals.vatExemptCents || 0,
          },
          // Cash on delivery: the rider collects the whole total.
          payment: { method: 'CASH', tenderedCents: 0 },
          customerId,
          ...(newCustomer ? { newCustomer } : {}),
          customerName: name,
          note: (notes || 'Order taken by the Alayon AI assistant').slice(0, 300),
          ...(await fulfilmentFor(q, { name, phone, customerId, address, notes, scheduledFor })),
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
  },
  {
    name: 'order_cancel_check',
    description: 'Which of the customer\'s orders a cancel would act on, and whether the POS still allows it (a queued job or an online order the store has not accepted).',
    endpoints: ['GET /service-orders', 'GET /online-orders', 'GET /sales'],
    args: { order_id: 'string', contact_number: 'phone' },
    required_args: [],
    async handler(ctx = {}) {
      try {
        const { c, job } = await findOrder(ctx);
        if (!job) return { ok: false, message: c ? 'This customer has no order to cancel.' : NOT_FOUND.message };
        const view = serviceOrderView(job);
        if (!view.cancellable) {
          return { ok: false, message: `Order ${job.reference} is already ${view.status_label}; it cannot be cancelled here.`, data: view };
        }
        return { ok: true, message: `Order ${job.reference} (${view.status_label}${view.scheduled_for ? `, ${view.scheduled_for}` : ''}) can be cancelled.`, data: view };
      } catch (e) { return fail(e, 'Could not check the order'); }
    },
  },
  {
    name: 'order_cancel',
    description: 'Cancel the customer\'s order in the POS while it is still queued, or an online order the store has not accepted yet.',
    mutating: true,
    preview: 'order_cancel_check',
    endpoints: ['PATCH /service-orders/:id/status', 'PATCH /online-orders/:id/status'],
    args: { order_id: 'string', contact_number: 'phone' },
    required_args: [],
    async handler(ctx = {}) {
      try {
        const { c, job } = await findOrder(ctx);
        if (!job) return { ok: false, message: c ? 'No matching order found.' : NOT_FOUND.message };
        const view = serviceOrderView(job);
        if (!view.cancellable) {
          return { ok: false, message: `Order ${job.reference} is already ${view.status_label}; staff will need to handle it.`, data: view };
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
  },
  {
    name: 'next_delivery',
    description: 'The customer\'s next delivery or pickup: an open delivery job from the POS, else the next run of their recurring delivery.',
    business_types: [...REFILLING, 'LAUNDRY'],
    endpoints: ['GET /customers', 'GET /service-orders', 'GET /online-orders', 'GET /water/subscriptions'],
    args: customerArgs,
    required_args: [],
    async handler(ctx = {}) {
      try {
        const c = await resolveToolCustomer(ctx);
        if (!c) return NOT_FOUND;
        const open = (await customerServiceOrders(c, { open: true })).filter((j) => j.fulfillment === 'DELIVERY' || j.status === 'PICKUP_SCHEDULED')
          .sort((a, b) => String(a.scheduledFor || '9999').localeCompare(String(b.scheduledFor || '9999')));
        if (open[0]) {
          const v = serviceOrderView(open[0]);
          return { ok: true, message: `Next: ${v.reference}, ${v.status_label}${v.scheduled_for ? ` on ${v.scheduled_for}` : ''}.`, data: { source: 'order', ...v } };
        }
        if (isRefilling()) {
          const next = (await customerRecurring(c)).filter((r) => r.active).sort((a, b) => String(a.next_delivery_on).localeCompare(String(b.next_delivery_on)))[0];
          if (next) return { ok: true, message: `Next recurring delivery on ${next.next_delivery_on}${next.window ? ` ${next.window}` : ''}: ${next.qty} × ${next.product}.`, data: { source: 'recurring', ...next } };
        }
        return { ok: true, message: 'No scheduled delivery.', data: null };
      } catch (e) { return fail(e, 'Could not read the deliveries'); }
    },
  },

  /* Refilling (water, LPG) */
  {
    name: 'recurring_deliveries',
    description: 'The customer\'s recurring refill deliveries from the POS: product, quantity, every how many days or which weekdays, delivery window and the next run.',
    business_types: REFILLING,
    endpoints: ['GET /customers', 'GET /water/subscriptions'],
    args: customerArgs,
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
          data: { customer_id: c.id, name: c.name, recurring_deliveries: recurring, next_recurring_delivery: next },
        };
      } catch (e) { return fail(e, 'Could not read the recurring deliveries'); }
    },
  },
  {
    name: 'container_balance',
    description: 'How many of the store\'s containers (gallons, tanks) the customer holds now, and the deposits paid on them.',
    business_types: REFILLING,
    endpoints: ['GET /customers'],
    args: customerArgs,
    required_args: [],
    async handler(ctx = {}) {
      try {
        const c = await resolveToolCustomer(ctx);
        if (!c) return NOT_FOUND;
        return {
          ok: true,
          message: `${c.name} holds ${c.bottlesHeld ?? 0} of the store's container(s)${c.depositsHeldCents ? ` with ${php(c.depositsHeldCents)} in deposits` : ''}.`,
          data: {
            customer_id: c.id, name: c.name,
            containers_held: c.bottlesHeld ?? 0,
            deposits_held_php: pesos(c.depositsHeldCents),
            deposits_held_display: php(c.depositsHeldCents),
          },
        };
      } catch (e) { return fail(e, 'Could not read the containers'); }
    },
  },

  /* Laundry */
  {
    name: 'laundry_pickup_schedule',
    description: 'Book a laundry pickup at the customer\'s address in the POS: the day, an optional time window, the services and express.',
    business_types: ['LAUNDRY'],
    mutating: true,
    endpoints: ['GET /customers', 'POST /service-orders/pickups'],
    args: { contact_number: 'phone', name: 'string', address: 'string', schedule: 'string', window: 'string', services: 'string', express: 'boolean', notes: 'string' },
    required_args: ['schedule'],
    async handler(ctx = {}) {
      const { args = {} } = ctx;
      const scheduledFor = parseSchedule(args.schedule);
      if (!scheduledFor || scheduledFor < todayIso()) return { ok: false, message: 'Which day should we pick up? (today, tomorrow or a date)', data: { missing: ['schedule'] } };
      try {
        const c = await resolveToolCustomer(ctx);
        const name = String(args.name || c?.name || '').trim();
        if (!name) return { ok: false, message: 'I need the customer\'s name for the pickup.', data: { missing: ['name'] } };
        const address = String(args.address || c?.address || '').trim();
        if (address.length < 5) return { ok: false, message: 'I need the pickup address (house no., street, barangay).', data: { missing: ['address'] } };
        const SERVICES = { wash: 'WASH', dry: 'DRY', fold: 'FOLD', iron: 'IRON', plantsa: 'IRON', 'dry clean': 'DRY_CLEAN', dryclean: 'DRY_CLEAN' };
        const wanted = String(args.services || '').toLowerCase();
        const services = [...new Set(Object.entries(SERVICES).filter(([w]) => wanted.includes(w)).map(([, s]) => s))];
        const job = await posPost('/service-orders/pickups', {
          customerName: name,
          customerPhone: posPhone(contactOf(ctx) || c?.phone || ''),
          address: address.slice(0, 300),
          scheduledFor,
          windowLabel: String(args.window || '').slice(0, 40),
          services,
          express: truthy(args.express),
          note: String(args.notes || 'Booked by the Alayon AI assistant').slice(0, 300),
          customerId: c?.id || null,
        });
        return {
          ok: true,
          message: `Pickup ${job?.reference || ''} booked for ${scheduledFor}${args.window ? ` ${args.window}` : ''}.`.replace('  ', ' '),
          data: { order_id: job?.id || null, reference: job?.reference || null, scheduled_for: scheduledFor, window: args.window || null, services, address },
        };
      } catch (e) { return fail(e, 'Could not book the pickup'); }
    },
  },

  /* Staff and reports (staff only) */
  {
    name: 'staff_lists',
    description: 'Staff only. The store\'s staff from the POS: name, role, whether active, and who is on shift now.',
    endpoints: ['GET /users'],
    admin_only: true,
    args: { on_duty: 'boolean', role: 'string' },
    required_args: [],
    async handler({ args = {} } = {}) {
      try {
        let staff = ((await posGet('/users')) || []).filter((u) => !u.deletedAt).map((u) => ({
          staff_id: u.id, name: u.name, role: u.roleTitle || u.role, active: !!u.active,
          on_duty: u.shiftStatus === 'CLOCKED_IN',
          clocked_in_at: u.clockedInAt || null,
        }));
        if (truthy(args.on_duty)) staff = staff.filter((s) => s.on_duty);
        if (args.role) staff = staff.filter((s) => String(s.role).toLowerCase().includes(String(args.role).toLowerCase()));
        return {
          ok: true,
          message: staff.length ? staff.slice(0, 10).map((s) => `${s.name} (${String(s.role).toLowerCase()}${s.on_duty ? ', on duty' : ''})`).join('; ') : 'No matching staff.',
          data: { total: staff.length, staff: staff.slice(0, 50) },
        };
      } catch (e) { return fail(e, 'Could not list the staff'); }
    },
  },
  {
    name: 'sales_summary',
    description: 'Staff only. Sales summary from the POS for a date range (default today): sales, transactions, average basket, top products, payments by method.',
    endpoints: ['GET /dashboard/summary'],
    admin_only: true,
    args: { from: 'string', to: 'string' },
    required_args: [],
    async handler({ args = {} } = {}) {
      try {
        const from = manilaIso(args.from), to = manilaIso(args.to || args.from, true);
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
  },
];

/** The default tools a store of this POS business type gets (all of them for an unknown type). */
export function defaultToolsFor(businessType) {
  const type = businessType ? String(businessType).toUpperCase() : null;
  return DEFAULT_TOOLS.filter((t) => !t.business_types || !type || t.business_types.includes(type));
}

// Registered even without a POS connection, so intents and the Studio always see them; a call
// then answers that the POS is not configured (PosError POS_NOT_CONFIGURED) instead of data.
export default ({ register }) => {
  for (const tool of DEFAULT_TOOLS) register({ mutating: false, ...tool, source: 'default' });
};
