// src/pos/data.js
// Read helpers over the POS API, shaped for the agent: money in pesos with a
// display string (POS keeps integer centavos), phones matched by their last 10
// digits (POS stores "0917 555 0548", the AI keeps "9175550548").
'use strict';

import { cached, posGet } from './client.js';

/* ── Formatting ─────────────────────────────────────────────── */

export const pesos = (cents) => Math.round(Number(cents) || 0) / 100;
export const php = (cents) =>
  `₱${pesos(cents).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const toCents = (amount) => Math.round((Number(amount) || 0) * 100);

/** Last 10 digits of a PH mobile number ("0917 555 0548", "+63917…", "917…" → "9175550548"). */
export function phoneKey(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  return d.length >= 10 ? d.slice(-10) : d || null;
}

/** "0917 555 0548" from any PH mobile form (what POS registers type). */
export function posPhone(phone) {
  const k = phoneKey(phone);
  return k && k.length === 10 ? `0${k.slice(0, 3)} ${k.slice(3, 6)} ${k.slice(6)}` : String(phone || '').trim();
}

/** Customer-facing words for POS job statuses (ServiceOrderStatus). */
export const STATUS_LABEL = {
  QUEUED: 'queued',
  IN_PROGRESS: 'being filled',
  FILLED: 'filled, waiting for pickup or delivery',
  PICKUP_SCHEDULED: 'pickup scheduled',
  PICKED_UP: 'picked up',
  RECEIVED: 'received',
  WASHING: 'washing',
  DRYING: 'drying',
  IRONING: 'ironing',
  READY: 'ready',
  OUT_FOR_DELIVERY: 'out for delivery',
  DELIVERED: 'delivered',
  CLAIMED: 'claimed',
  CANCELLED: 'cancelled',
  // Online (storefront) order statuses.
  PENDING: 'received, waiting for the store to accept it',
  ACCEPTED: 'accepted by the store',
  PREPARING: 'being prepared',
  COMPLETED: 'completed',
  // Sale statuses.
  VOIDED: 'voided',
  REFUNDED: 'refunded',
};
export const OPEN_STATUSES = new Set(['QUEUED', 'IN_PROGRESS', 'FILLED', 'PICKUP_SCHEDULED', 'PICKED_UP', 'RECEIVED', 'WASHING', 'DRYING', 'IRONING', 'READY', 'OUT_FOR_DELIVERY',
  'PENDING', 'ACCEPTED', 'PREPARING']);
/** Statuses a customer may still cancel themselves: a queued job, or an online order the store has not accepted. */
export const CANCELLABLE = { service: new Set(['QUEUED']), online: new Set(['PENDING']) };

/* ── Customers ──────────────────────────────────────────────── */

export async function listCustomers() {
  return cached('customers', async () => (await posGet('/customers')) || []);
}

export async function findCustomerByPhone(phone) {
  const key = phoneKey(phone);
  if (!key || key.length < 7) return null;
  const rows = await listCustomers();
  return rows.find((c) => !c.deletedAt && phoneKey(c.phone) === key) || null;
}

export async function getCustomer(id) {
  return posGet(`/customers/${encodeURIComponent(id)}`);
}

/** The customer for a tool call: an explicit customer_id, else the phone in args or the session. */
export async function resolveToolCustomer({ args = {}, session, contactNumber } = {}) {
  if (args.customer_id && /^[0-9a-f-]{36}$/i.test(String(args.customer_id))) {
    try { return await getCustomer(args.customer_id); } catch { /* fall back to phone */ }
  }
  const phone = args.contact_number || args.phone || contactNumber || session?.contact_number || null;
  return phone ? findCustomerByPhone(phone) : null;
}

export function customerView(c) {
  if (!c) return null;
  return {
    customer_id: c.id,
    name: c.name,
    phone: c.phone,
    address: c.address || null,
    addresses: (c.addresses || []).map((a) => ({ id: a.id, label: a.label, text: a.text || a.line || null, is_default: !!a.isDefault })),
    balance_php: pesos(c.balanceCents),
    balance_display: php(c.balanceCents),
    owes: (c.balanceCents || 0) > 0,
    credit_limit_php: pesos(c.creditLimitCents),
    bottles_held: c.bottlesHeld ?? 0,
    deposits_held_php: pesos(c.depositsHeldCents),
    active_recurring_deliveries: c.activeSubscriptions ?? 0,
    note: c.note || null,
    customer_since: c.createdAt,
  };
}

/* ── Catalog ────────────────────────────────────────────────── */

export async function getCatalog() {
  return cached('catalog', async () => {
    const data = await posGet('/catalog');
    const categories = new Map((data?.categories || []).map((c) => [c.id, c.name]));
    const products = (data?.products || [])
      .filter((p) => !p.deletedAt && p.available !== false)
      .map((p) => ({
        product_id: p.id,
        name: p.name,
        category: categories.get(p.categoryId) || null,
        price_php: pesos(p.priceCents),
        price_display: php(p.priceCents),
        price_cents: p.priceCents,
        unit: p.unit || 'pc',
        sold_out: !!p.soldOut,
        is_deposit: !!p.isDeposit,
        in_stock: p.trackStock ? Number(p.stock) > 0 : true,
        stock: p.trackStock ? Number(p.stock) : null,
        available_online: p.availableOnline !== false,
        description: p.description || null,
        price_tiers: (p.priceTiers || []).map((t) => ({ min_qty: t.minQty, unit_price_php: pesos(t.unitPriceCents), unit_price_cents: t.unitPriceCents })),
      }));
    return { products, categories: [...categories.values()] };
  });
}

const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim();

/** Products whose name or category matches the words in `query` ("5 gallon round", "slim", "alkaline"). */
export function matchProducts(products, query) {
  const q = norm(query).replace(/\bgallons?\b/g, 'gal').replace(/\bgalon\b/g, 'gal');
  if (!q) return products;
  const words = q.split(' ').filter((w) => w.length > 1 || /\d/.test(w));
  const scored = products.map((p) => {
    const hay = norm(`${p.name} ${p.category || ''}`).replace(/\bgallons?\b/g, 'gal');
    const score = words.reduce((n, w) => n + (hay.includes(w) ? 1 : 0), 0);
    return { p, score };
  }).filter((x) => x.score > 0);
  scored.sort((a, b) => b.score - a.score || a.p.price_cents - b.p.price_cents);
  return scored.map((x) => x.p);
}

// Words in an order message that never name a product (Tagalog, English, Taglish).
const ORDER_FILLER = new Set(('order orders paorder magorder pa po ng nang mga ako ko akin gusto pwede pwde puede pls please paki pakideliver '
  + 'isa dalawa tatlo apat lima anim yung ang sa na nga naman din rin lang deliver delivery dito bahay want like would the and for can '
  + 'have some get mag bili bibili bumili kuha kukuha kunin pick pickup today ngayon bukas later mamaya thanks salamat hello pcs piraso '
  + 'piece pieces tuloy sige yes okay go ahead').split(' '));

/** The product words of a customer's order message ("Pa-order po ng 2 Cheese Sticks" → "cheese sticks"), or ''. */
export function productWordsFromMessage(text) {
  return norm(text).split(' ').filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !ORDER_FILLER.has(w)).join(' ');
}

/** The default refill product for an order: matches the words given, else the cheapest regular refill. */
export async function pickRefillProduct({ productId, size } = {}) {
  const { products } = await getCatalog();
  return pickProduct(products, { productId, size });
}

/** pickRefillProduct on a given catalog: the named item, a water store's default refill, or null. */
export function pickProduct(products, { productId, size } = {}) {
  const sellable = (products || []).filter((p) => !p.is_deposit && !p.sold_out);
  if (productId) return sellable.find((p) => p.product_id === productId) || null;
  const refills = sellable.filter((p) => /refill/i.test(p.name) || /refill/i.test(p.category || ''));
  const pool = refills.length ? refills : sellable;
  if (size) {
    const hit = matchProducts(pool, size)[0] || (refills.length ? null : matchProducts(sellable, size)[0]);
    if (hit) return hit;
  }
  // A store without refills (a restaurant, say) has no default item: an order for words that
  // match nothing must not become its cheapest product. The caller asks which item instead.
  if (!refills.length) return null;
  // "Refill · 5-gal round" before "Alkaline refill · 5-gal round": the plain refill is the cheapest.
  return [...pool].sort((a, b) => a.price_cents - b.price_cents)[0] || null;
}

/* ── Jobs (service orders) ──────────────────────────────────── */

export async function listServiceOrders({ open } = {}) {
  const qs = open === undefined ? '' : `?open=${open ? 'true' : 'false'}`;
  return (await posGet(`/service-orders${qs}`)) || [];
}

/** Storefront orders (POS "online orders"), newest first. Empty when the POS user may not read them. */
export async function listOnlineOrders() {
  try {
    const data = await posGet('/online-orders?pageSize=200');
    return Array.isArray(data) ? data : (data?.orders || []);
  } catch (e) {
    if (e?.status === 403 || e?.status === 404) return [];
    throw e;
  }
}

/** An online order in the same shape as a service order job, so status/list/cancel treat both alike. */
export function onlineOrderAsJob(o) {
  return {
    id: o.id,
    reference: o.reference,
    kind: 'ONLINE',
    source: 'online',
    status: o.status,
    fulfillment: o.fulfillment,
    qty: (o.items || []).reduce((n, i) => n + (Number(i.qty) || 0), 0),
    items: (o.items || []).map((i) => ({ name: i.name, qty: i.qty })),
    address: o.address || null,
    scheduledFor: null,
    amountDueCents: o.totalCents,
    paymentMethod: o.paymentMethod,
    customerId: null,
    customerName: o.customerName,
    customerPhone: o.customerPhone,
    assignedToName: o.assignedToName || null,
    createdAt: o.createdAt,
  };
}

/**
 * Every order for a customer: POS jobs (counter and agent orders) and storefront orders,
 * matched by customer id or phone. `phone` alone finds storefront orders of someone who is
 * not a POS customer yet (guest checkout).
 */
export async function customerServiceOrders(customer, { open, phone, sales = false } = {}) {
  const key = phoneKey(customer?.phone || phone);
  if (!customer && !key) return [];
  const [jobs, online, sold] = await Promise.all([
    customer ? listServiceOrders({ open }) : Promise.resolve([]),
    listOnlineOrders(),
    // Sales are never open: a delivery sale with no job is already paid or charged.
    sales && customer && open !== true ? customerSales(customer) : Promise.resolve([]),
  ]);
  const mine = jobs.filter((o) => (customer && o.customerId === customer.id) || (key && phoneKey(o.customerPhone) === key));
  const web = online.filter((o) => key && phoneKey(o.customerPhone) === key).map(onlineOrderAsJob)
    .filter((o) => open === undefined || OPEN_STATUSES.has(o.status) === Boolean(open));
  return [...mine, ...web, ...sold].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

export function serviceOrderView(o) {
  return {
    order_id: o.id,
    reference: o.reference,
    kind: o.kind,
    status: o.status,
    status_label: STATUS_LABEL[o.status] || String(o.status || '').toLowerCase(),
    fulfillment: o.fulfillment,
    qty: o.qty,
    address: o.address || null,
    scheduled_for: o.scheduledFor || null,
    window: o.windowLabel || null,
    amount_due_php: pesos(o.amountDueCents),
    amount_due_display: php(o.amountDueCents),
    rider: o.assignedToName || null,
    created_at: o.createdAt,
    delivered_at: o.deliveredAt || null,
    source: o.source || 'pos',
    ...(o.items ? { items: o.items } : {}),
    ...(o.source === 'online' ? { cancellable: CANCELLABLE.online.has(o.status) } : { cancellable: CANCELLABLE.service.has(o.status) }),
  };
}

/* ── Recurring deliveries (POS "water subscriptions") ───────── */

export async function customerRecurring(customer) {
  if (!customer) return [];
  const rows = (await posGet('/water/subscriptions')) || [];
  return rows.filter((s) => s.customerId === customer.id).map((s) => ({
    recurring_id: s.id,
    product: s.productName,
    qty: s.qty,
    unit_price_php: pesos(s.unitPriceCents),
    every_days: s.intervalDays || null,
    weekdays: s.weekdays || [],
    next_delivery_on: s.nextRunOn,
    window: s.windowLabel || null,
    address: s.address || null,
    active: !!s.isActive,
  }));
}

/* ── Sales (counter and agent orders with no job) ────────────── */

/** A sale with no refill or laundry job, in the job shape so order lookups treat all orders alike. */
export function saleAsJob(s) {
  return {
    id: s.id,
    reference: s.receiptNo,
    kind: 'SALE',
    source: 'sale',
    status: s.status,
    fulfillment: s.orderType === 'DELIVERY' ? 'DELIVERY' : s.orderType === 'TAKEOUT' ? 'PICKUP' : s.orderType,
    qty: (s.lines || []).reduce((n, l) => n + (Number(l.qty) || 0), 0),
    items: (s.lines || []).map((l) => ({ name: l.name, qty: l.qty })),
    address: s.delivery?.line || null,
    scheduledFor: null,
    amountDueCents: s.totalCents,
    paymentMethod: s.paymentMethod,
    customerId: s.customerId || null,
    customerName: s.customerName,
    customerPhone: s.delivery?.contactPhone || null,
    createdAt: s.createdAt,
  };
}

/** The customer's sales that carry no job (a job is listed on its own), newest first. */
export async function customerSales(customer) {
  if (!customer?.name) return [];
  try {
    const rows = (await posGet(`/sales?pageSize=100&q=${encodeURIComponent(customer.name)}`)) || [];
    return (Array.isArray(rows) ? rows : rows.sales || [])
      .filter((s) => s.customerId === customer.id && !s.job && !s.deletedAt)
      .map(saleAsJob);
  } catch (e) {
    if (e?.status === 403) return [];
    throw e;
  }
}
