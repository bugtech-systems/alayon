import { one } from '../db.js';
import { sanitizePhoneNumber } from '../utils/helpers.js';
import { log } from '../logger.js';
import { posEnabled } from '../pos/client.js';
import {
  findCustomerByPhone, customerServiceOrders, customerRecurring, OPEN_STATUSES, php, pesos, STATUS_LABEL,
} from '../pos/data.js';

/**
 * The customer for a turn. `customer` is the AI-side record (SMS opt-in, linked
 * to the session); `snapshot` is the business view the composer may quote.
 * With POS configured the snapshot comes from the POS store customer (matched
 * by phone), so balances, bottles and orders are the POS's own numbers.
 */
export async function resolveCustomer({ customerId, contactNumber }) {
  const local = await resolveLocalCustomer({ customerId, contactNumber });
  if (!posEnabled()) return local;
  const phone = contactNumber || local.customer?.phone || null;
  if (!phone) return local;
  try {
    const posCustomer = await findCustomerByPhone(phone);
    if (!posCustomer) return { customer: local.customer, snapshot: local.snapshot ? { ...local.snapshot, pos_customer: false } : null };
    return { customer: local.customer, snapshot: await buildPosSnapshot(posCustomer, local.customer) };
  } catch (e) {
    // The POS being down must not break the chat: fall back to what the AI database knows.
    log.warn('[customerState] POS lookup failed:', e.message);
    return local;
  }
}

async function buildPosSnapshot(c, localCustomer) {
  const [jobs, recurring] = await Promise.all([
    customerServiceOrders(c).catch(() => []),
    customerRecurring(c).catch(() => []),
  ]);
  const open = jobs.filter((j) => OPEN_STATUSES.has(j.status));
  const activeRecurring = recurring.filter((r) => r.active);
  const summary = [
    `${open.length} open order(s)`,
    c.balanceCents > 0 ? `owes ${php(c.balanceCents)}` : null,
    `${c.bottlesHeld ?? 0} bottle(s) held`,
    activeRecurring.length ? `recurring: ${activeRecurring.map((r) => `${r.qty}× ${r.product} every ${r.every_days || '?'}d`).join('; ')}` : null,
  ].filter(Boolean);
  return {
    source: 'pos',
    pos_customer: true,
    customer_id: localCustomer?.id || null,
    pos_customer_id: c.id,
    name: c.name,
    phone: c.phone,
    address: c.address || null,
    active_orders: open.length,
    total_orders: jobs.length,
    last_order: jobs[0] ? { reference: jobs[0].reference, status: STATUS_LABEL[jobs[0].status] || jobs[0].status, at: jobs[0].createdAt } : null,
    balance_php: pesos(c.balanceCents),
    credit_limit: c.creditLimitCents ? pesos(c.creditLimitCents) : null,
    bottles_held: c.bottlesHeld ?? 0,
    deposits_held_php: pesos(c.depositsHeldCents),
    recurring_deliveries: activeRecurring,
    has_default_address: Boolean(c.address),
    summary: summary.join(', '),
  };
}

async function resolveLocalCustomer({ customerId, contactNumber }) {
  let customer = null;

  if (customerId) {
    customer = await one(
      `SELECT * FROM customers WHERE id = $1 AND deleted_at IS NULL`,
      [customerId],
    );
  }

  if (!customer && contactNumber) {
    customer = await one(
      `SELECT * FROM customers WHERE phone = $1 AND deleted_at IS NULL LIMIT 1`,
      [sanitizePhoneNumber(contactNumber)],
    );
  }

  const snapshot = customer ? await buildSnapshot(customer) : null;
  return { customer, snapshot };
}

async function buildSnapshot(customer) {
  const [orders, profile, addresses, balance] = await Promise.all([
    one(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status IN ('pending','out_for_delivery'))::int AS active,
              MAX(order_date) AS last_order_date
         FROM orders WHERE customer_id = $1 AND deleted_at IS NULL`,
      [customer.id],
    ),
    one(
      `SELECT * FROM customer_water_profiles
        WHERE customer_id = $1 AND deleted_at IS NULL LIMIT 1`,
      [customer.id],
    ),
    one(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE is_default = 1)::int AS has_default
         FROM addresses WHERE customer_id = $1 AND deleted_at IS NULL`,
      [customer.id],
    ),
    one(
      `SELECT COALESCE(SUM(total_amount),0)::numeric AS lifetime
         FROM orders WHERE customer_id = $1 AND deleted_at IS NULL AND status = 'completed'`,
      [customer.id],
    ),
  ]);

  const summary = [];
  if (orders) summary.push(`${orders.active || 0} active order(s)`);
  if (profile?.credit_limit) summary.push(`credit limit ₱${profile.credit_limit}`);
  if (profile?.consumption_per_day) summary.push(`~${profile.consumption_per_day}L/day`);
  if (addresses?.has_default) summary.push('has default address');

  return {
    customer_id: customer.id,
    name: [customer.first_name, customer.last_name].filter(Boolean).join(' ') || customer.phone,
    phone: customer.phone,
    status: customer.status,
    active_orders: orders?.active || 0,
    total_orders: orders?.total || 0,
    lifetime_value: Number(balance?.lifetime || 0),
    credit_limit: profile?.credit_limit ? Number(profile.credit_limit) : null,
    consumption_per_day: profile?.consumption_per_day ? Number(profile.consumption_per_day) : null,
    preferred_delivery_day: profile?.preferred_delivery_day || null,
    preferred_container: profile?.preferred_container_type || null,
    auto_reorder: profile?.auto_reorder === 1,
    has_default_address: (addresses?.has_default || 0) > 0,
    summary: summary.join(', ') || null,
  };
}