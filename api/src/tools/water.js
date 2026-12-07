'use strict';

import { q } from '../db.js';
import { sanitizePhoneNumber } from '../utils/helpers.js';
import { id } from '../utils/ids.js';

const now = () => Date.now();
const DAY_MS = 24 * 60 * 60 * 1000;
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;



export default ({ register }) => {
  register({
    name: 'water.inventory',
    description: 'Return current inventory (refilled and empty jugs).',
    mutating: false,
    args: {},
    async handler() {
      const rows = await q(
        `SELECT refilled_jugs, empty_jugs, reserved_jugs
           FROM inventory WHERE deleted_at IS NULL
          ORDER BY updated_at DESC LIMIT 1`
      );
      if (!rows[0]) return { ok: false, message: 'No inventory record.' };
      const r = rows[0];
      return {
        ok: true,
        message: `Refilled jugs: ${r.refilled_jugs}, empty: ${r.empty_jugs}.`,
        data: {
          refilled_jugs: r.refilled_jugs,
          empty_jugs: r.empty_jugs,
          available: (r.refilled_jugs ?? 0) - (r.reserved_jugs ?? 0),
        },
      };
    },
  });

  register({
    name: 'water.next_delivery',
    description: 'Return the most recent scheduled delivery for a customer.',
    mutating: false,
    args: { customer_id: 'string' },
    async handler({ args = {} } = {}) {
      if (!args.customer_id) return { ok: false, message: 'customer_id required.' };
      const rows = await q(
        `SELECT id, status, delivery_date FROM orders
          WHERE customer_id = $1 AND deleted_at IS NULL AND status != 'completed'
          ORDER BY delivery_date ASC NULLS LAST LIMIT 1`,
        [args.customer_id]
      );
      return rows[0]
        ? { ok: true, message: 'Next delivery found.', data: rows[0] }
        : { ok: true, message: 'No scheduled delivery.', data: null };
    },
  });

    /* ── water.order.create ──────────────────────────────────── */
  register({
    name: 'water.order.create',
    description: 'Create a water delivery order.',
    mutating: true,
    args: {
      contact_number: 'phone',
      order_type: 'string',
      quantity: 'number',
      size: 'string',
      address: 'string',
      schedule: 'string',
      notes: 'string',
    },
    async handler({ args = {} }) {
      const phone = String(args.contact_number || args.phone || '').trim();
      if (!phone) {
        return { ok: false, message: 'Contact number is required.' };
      }

      const customer = await findCustomerByPhone(phone);
      if (!customer) {
        return {
          ok: false,
          message:
            'I could not find your account. Please subscribe first or check your number.',
          data: { found: false, phone },
        };
      }

      const quantity = Number(args.quantity);
      if (!quantity || quantity <= 0) {
        return { ok: false, message: 'How many containers would you like?' };
      }
      if (!args.address) {
        return { ok: false, message: 'What is the delivery address?' };
      }

      const size = args.size || '5-gallon';
      const orderType = args.order_type || 'refill';

      const product = await findJugProduct(size);
      const unitPrice = Number(product?.price || defaultPrice(size));
      const total = unitPrice * quantity;
      const t = now();

      const addressId = await upsertAddress(customer.id, args.address, t);

      const orderId = id('ord');
      const orderNumber = `AW-${t.toString(36).toUpperCase().slice(-6)}`;

      await q(
        `INSERT INTO orders
           (id, customer_id, address_id, order_number, order_date, status,
            total_amount, order_quantity, notes, delivery_date,
            estimated_delivery_time, metadata, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,'pending',$6,$7,$8,$9,$10,$11,$12,$12)`,
        [
          orderId,
          customer.id,
          addressId,
          orderNumber,
          t,
          total,
          quantity,
          args.notes || null,
          t + 12 * 60 * 60 * 1000,
          args.schedule || 'ASAP',
          JSON.stringify({
            kind: 'water_delivery',
            size,
            order_type: orderType,
            unit_price: unitPrice,
          }),
          t,
        ],
      );

      if (product) {
        await q(
          `INSERT INTO order_items
             (id, order_id, product_id, quantity, unit_price, total_price,
              created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$7)`,
          [id('oi'), orderId, product.id, quantity, unitPrice, total, t],
        );
      }

      return {
        ok: true,
        message: `Your water order ${orderNumber} has been placed.`,
        data: {
          order_id: orderId,
          order_number: orderNumber,
          customer_name: fullName(customer),
          contact_number: phone,
          order_type: orderType,
          size,
          quantity,
          unit_price_php: unitPrice,
          total_php: round2(total),
          address: args.address,
          schedule: args.schedule || 'ASAP',
          status: 'pending',
        },
      };
    },
  });

  /* ── water.order.status ──────────────────────────────────── */
  register({
    name: 'water.order.status',
    description: 'Look up an existing water order status.',
    mutating: false,
    args: { order_id: 'string', contact_number: 'phone' },
    async handler({ args = {} }) {
      const orderId = String(args.order_id || '').trim();
      const phone = String(args.contact_number || args.phone || '').trim();

      let rows = [];
      if (orderId) {
        rows = await q(
          `SELECT * FROM orders
            WHERE (id = $1 OR order_number = $1) AND deleted_at IS NULL
            LIMIT 1`,
          [orderId],
        );
      } else if (phone) {
        rows = await q(
          `SELECT o.* FROM orders o
             JOIN customers c ON c.id = o.customer_id
            WHERE c.phone = $1 AND o.deleted_at IS NULL
            ORDER BY o.order_date DESC LIMIT 2`,
          [sanitizePhoneNumber(phone)],
        );
      }

      const o = rows[0];
      if (!o) {
        return {
          ok: false,
          message: 'I could not find that order.',
          data: { found: false, order_id: orderId || null },
        };
      }

      const items = await q(
        `SELECT quantity, unit_price, total_price FROM order_items
          WHERE order_id = $1 AND deleted_at IS NULL`,
        [o.id],
      );

      return {
        ok: true,
        message: `Your order ${o.order_number} is currently ${o.status}.`,
        data: {
          order_id: o.id,
          order_number: o.order_number,
          status: o.status,
          amount_php: round2(Number(o.total_amount)),
          quantity: o.order_quantity,
          order_date: o.order_date,
          delivery_date: o.delivery_date,
          estimated_delivery_time: o.estimated_delivery_time || null,
          items_count: items.length,
          items: items.map((i) => ({
            quantity: i.quantity,
            unit_price: round2(Number(i.unit_price)),
            total: round2(Number(i.total_price)),
          })),
        },
      };
    },
  });

  /* ── water.order.cancel ──────────────────────────────────── */
  register({
    name: 'water.order.cancel',
    description: 'Cancel a pending water order.',
    mutating: true,
    args: { order_id: 'string' },
    async handler({ args = {} }) {
      const orderId = String(args.order_id || '').trim();
      if (!orderId) return { ok: false, message: 'Order ID is required.' };

      const rows = await q(
        `SELECT * FROM orders
          WHERE (id = $1 OR order_number = $1) AND deleted_at IS NULL
          LIMIT 1`,
        [orderId],
      );
      const o = rows[0];
      if (!o) return { ok: false, message: 'Order not found.' };

      if (['completed', 'delivered', 'out_for_delivery'].includes(o.status)) {
        return {
          ok: false,
          message: 'This order is already on the way and can no longer be cancelled.',
          data: { order_id: o.id, status: o.status },
        };
      }

      await q(
        `UPDATE orders SET status = 'cancelled', updated_at = $1 WHERE id = $2`,
        [now(), o.id],
      );

      return {
        ok: true,
        message: `Order ${o.order_number} has been cancelled.`,
        data: {
          order_id: o.id,
          order_number: o.order_number,
          status: 'cancelled',
          refund_due_php: round2(Number(o.total_amount)),
        },
      };
    },
  });

  /* ── water.order.update ──────────────────────────────────── */
  register({
    name: 'water.order.update',
    description: 'Modify an existing pending order (quantity or schedule).',
    mutating: true,
    args: {
      order_id: 'string',
      change_details: 'string',
      new_quantity: 'number',
      new_schedule: 'string',
    },
    async handler({ args = {} }) {
      const orderId = String(args.order_id || '').trim();
      if (!orderId) return { ok: false, message: 'Order ID is required.' };

      const rows = await q(
        `SELECT * FROM orders
          WHERE (id = $1 OR order_number = $1) AND deleted_at IS NULL
          LIMIT 1`,
        [orderId],
      );
      const o = rows[0];
      if (!o) return { ok: false, message: 'Order not found.' };

      if (['completed', 'delivered', 'out_for_delivery'].includes(o.status)) {
        return {
          ok: false,
          message: 'This order is already on the way and can no longer be changed.',
          data: { order_id: o.id, status: o.status },
        };
      }

      const patch = {};
      const t = now();

      if (args.new_quantity != null && Number(args.new_quantity) > 0) {
        const qty = Number(args.new_quantity);
        const unitPrice =
          Number(o.total_amount) / Math.max(1, Number(o.order_quantity));
        patch.order_quantity = qty;
        patch.total_amount = round2(qty * unitPrice);
      }
      if (args.new_schedule) {
        patch.estimated_delivery_time = args.new_schedule;
      }

      if (Object.keys(patch).length === 0) {
        return {
          ok: false,
          message: 'What would you like to change on this order?',
          data: { order_id: o.id },
        };
      }

      const fields = Object.keys(patch);
      const values = Object.values(patch);
      const setSql = fields.map((f, i) => `${f} = $${i + 1}`).join(', ');
      await q(
        `UPDATE orders SET ${setSql}, updated_at = $${fields.length + 1} WHERE id = $${fields.length + 2}`,
        [...values, t, o.id],
      );

      return {
        ok: true,
        message: `Order ${o.order_number} has been updated.`,
        data: {
          order_id: o.id,
          order_number: o.order_number,
          updated_fields: fields,
          new_quantity: patch.order_quantity ?? o.order_quantity,
          new_total_php: round2(patch.total_amount ?? Number(o.total_amount)),
          new_schedule: patch.estimated_delivery_time || o.estimated_delivery_time,
        },
      };
    },
  });

  /* ══════════════════════════════════════════════════════════
   * ORDERS — READ TOOLS (AI context, token-friendly)
   * ══════════════════════════════════════════════════════════ */

  /* ── water.orders.list ───────────────────────────────────── */
  register({
    name: 'water.orders.list',
    description:
      'List a customer\'s recent water orders with a status summary. Returns an aggregated view: counts per status plus a compact recent-orders list. Use this when the customer asks "what are my orders", "show my order history", "do I have pending orders", or similar.',
    mutating: false,
    args: {
      contact_number: 'phone',
      status: 'string',   // pending | processing | out_for_delivery | completed | delivered | cancelled | all
      limit: 'number',    // how many recent rows to return (default 5, max 20)
    },
    async handler({ args = {} }) {
      const phone = String(args.contact_number || args.phone || '').trim();
      if (!phone) {
        return { ok: false, message: 'Contact number is required to list orders.' };
      }

      const customer = await findCustomerByPhone(phone);
      if (!customer) {
        return {
          ok: false,
          message: 'I could not find your account. Please check your number or subscribe first.',
          data: { found: false, phone },
        };
      }

      const status = String(args.status || 'all').toLowerCase();
      const limit = Math.min(Math.max(Number(args.limit) || 5, 1), 20);

      // Status summary counts
      const summaryRows = await q(
        `SELECT status, COUNT(*)::int AS n, SUM(total_amount)::numeric AS amount
           FROM orders
          WHERE customer_id = $1 AND deleted_at IS NULL
          GROUP BY status`,
        [customer.id],
      );
      const summary = summaryRows.reduce((acc, r) => {
        acc[r.status] = { count: Number(r.n), amount_php: round2(Number(r.amount)) };
        return acc;
      }, {});
      const totalOrders = Object.values(summary).reduce((s, v) => s + v.count, 0);

      // Recent rows (filtered by status when not 'all')
      const whereStatus = status !== 'all' ? `AND status = $2` : '';
      const params = status !== 'all' ? [customer.id, status, limit] : [customer.id, limit];
      const limitParam = status !== 'all' ? '$3' : '$2';

      const recent = await q(
        `SELECT id, order_number, status, total_amount, order_quantity,
                order_date, delivery_date, estimated_delivery_time
           FROM orders
          WHERE customer_id = $1 AND deleted_at IS NULL ${whereStatus}
          ORDER BY order_date DESC
          LIMIT ${limitParam}`,
        params,
      );

      return {
        ok: true,
        message:
          totalOrders === 0
            ? 'You have no orders yet.'
            : `You have ${totalOrders} order${totalOrders === 1 ? '' : 's'} on record.`,
        data: {
          found: true,
          customer_name: fullName(customer),
          total_orders: totalOrders,
          status_summary: summary,
          recent_orders: recent.map((o) => ({
            order_number: o.order_number,
            status: o.status,
            quantity: Number(o.order_quantity),
            total_php: round2(Number(o.total_amount)),
            ordered_at: o.order_date,
            delivery_date: o.delivery_date,
            schedule: o.estimated_delivery_time || null,
          })),
        },
      };
    },
  });

  /* ── water.orders.stats ──────────────────────────────────── */
  register({
    name: 'water.orders.stats',
    description:
      'Return aggregated order statistics for a customer over a time window: total spend, number of orders, average order value, top products bought, and status breakdown. Token-friendly — one compact object. Use for "how much have I spent", "how often do I order", "what do I usually order".',
    mutating: false,
    args: {
      contact_number: 'phone',
      days: 'number', // lookback window in days (default 90, max 365)
    },
    async handler({ args = {} }) {
      const phone = String(args.contact_number || args.phone || '').trim();
      if (!phone) {
        return { ok: false, message: 'Contact number is required.' };
      }

      const customer = await findCustomerByPhone(phone);
      if (!customer) {
        return {
          ok: false,
          message: 'I could not find your account.',
          data: { found: false, phone },
        };
      }

      const days = Math.min(Math.max(Number(args.days) || 90, 1), 365);
      const since = now() - days * DAY_MS;

      const totals = await q(
        `SELECT
            COUNT(*)::int                                  AS order_count,
            COALESCE(SUM(total_amount), 0)::numeric        AS total_spent,
            COALESCE(AVG(total_amount), 0)::numeric        AS avg_order_value,
            COALESCE(SUM(order_quantity), 0)::int          AS total_quantity,
            MAX(order_date)                                AS last_order_at
           FROM orders
          WHERE customer_id = $1 AND deleted_at IS NULL AND order_date >= $2`,
        [customer.id, since],
      );
      const t = totals[0] || {};

      const topProducts = await q(
        `SELECT oi.product_id,
                COALESCE(p.name, oi.product_id) AS name,
                SUM(oi.quantity)::int          AS qty,
                SUM(oi.total_price)::numeric   AS amount
           FROM order_items oi
           JOIN orders o        ON o.id = oi.order_id
        LEFT JOIN products p    ON p.id = oi.product_id
          WHERE o.customer_id = $1
            AND o.deleted_at IS NULL
            AND oi.deleted_at IS NULL
            AND o.order_date >= $2
          GROUP BY oi.product_id, p.name
          ORDER BY qty DESC
          LIMIT 3`,
        [customer.id, since],
      );

      return {
        ok: true,
        message: `Order stats for the last ${days} days.`,
        data: {
          found: true,
          customer_name: fullName(customer),
          window_days: days,
          order_count: Number(t.order_count || 0),
          total_spent_php: round2(Number(t.total_spent || 0)),
          avg_order_value_php: round2(Number(t.avg_order_value || 0)),
          total_quantity: Number(t.total_quantity || 0),
          last_order_at: t.last_order_at || null,
          top_products: topProducts.map((p) => ({
            name: p.name,
            quantity: Number(p.qty),
            amount_php: round2(Number(p.amount)),
          })),
        },
      };
    },
  });

  /* ══════════════════════════════════════════════════════════
   * WATER PROFILE — READ TOOL (AI context, token-friendly)
   * ══════════════════════════════════════════════════════════ */

  /* ── water.profile.get ───────────────────────────────────── */
  register({
    name: 'water.profile.get',
    description:
      'Return a customer\'s water profile: preferred container, delivery day, credit limit, consumption rate, auto-reorder settings, refill credit balance, and default stocking level. Compact single object. Use when the customer asks "what is my profile", "what are my water settings", "do I have credit", "when is my usual delivery", or when you need context before creating a reorder.',
    mutating: false,
    args: { contact_number: 'phone' },
    async handler({ args = {} }) {
      const phone = String(args.contact_number || args.phone || '').trim();
      if (!phone) {
        return { ok: false, message: 'Contact number is required.' };
      }

      const customer = await findCustomerByPhone(phone);
      if (!customer) {
        return {
          ok: false,
          message: 'I could not find your account.',
          data: { found: false, phone },
        };
      }

      const rows = await q(
        `SELECT * FROM customer_water_profiles
          WHERE customer_id = $1 AND deleted_at IS NULL
          LIMIT 1`,
        [customer.id],
      );
      const p = rows[0];

      if (!p) {
        return {
          ok: true,
          message: 'No water profile is set up for this account yet.',
          data: {
            found: true,
            has_profile: false,
            customer_name: fullName(customer),
          },
        };
      }

      const creditEarned = Number(p.refill_credit_earned || 0);
      const creditUsed = Number(p.refill_credit_used || 0);
      const creditBalance = round2(creditEarned - creditUsed);

      return {
        ok: true,
        message: 'Water profile loaded.',
        data: {
          found: true,
          has_profile: true,
          customer_name: fullName(customer),
          contact_number: phone,
          credit_limit_php: p.credit_limit != null ? round2(Number(p.credit_limit)) : null,
          custom_price_php: p.custom_price != null ? round2(Number(p.custom_price)) : null,
          preferred_container: p.preferred_container_type || null,
          preferred_delivery_day: p.preferred_delivery_day || null,
          consumption_per_day: p.consumption_per_day != null ? Number(p.consumption_per_day) : null,
          default_stocking_level: p.default_stocking_level != null ? Number(p.default_stocking_level) : null,
          auto_reorder: !!p.auto_reorder,
          reorder_threshold_percent:
            p.reorder_threshold_percent != null ? Number(p.reorder_threshold_percent) : null,
          refill_credit: {
            earned_php: round2(creditEarned),
            used_php: round2(creditUsed),
            balance_php: creditBalance,
          },
        },
      };
    },
  });

  /* ── water.profile.summary ───────────────────────────────── */
  register({
    name: 'water.profile.summary',
    description:
      'Return a combined, token-friendly snapshot of a customer: basic account info, water profile flags, and lifetime order totals. One compact object — ideal as context before answering general questions like "tell me about my account" or "how am I doing".',
    mutating: false,
    args: { contact_number: 'phone' },
    async handler({ args = {} }) {
      const phone = String(args.contact_number || args.phone || '').trim();
      if (!phone) {
        return { ok: false, message: 'Contact number is required.' };
      }

      const customer = await findCustomerByPhone(phone);
      if (!customer) {
        return {
          ok: false,
          message: 'I could not find your account.',
          data: { found: false, phone },
        };
      }

      const [profileRows, orderTotals] = await Promise.all([
        q(
          `SELECT preferred_container_type, preferred_delivery_day,
                  auto_reorder, credit_limit,
                  refill_credit_earned, refill_credit_used
             FROM customer_water_profiles
            WHERE customer_id = $1 AND deleted_at IS NULL
            LIMIT 1`,
          [customer.id],
        ),
        q(
          `SELECT COUNT(*)::int                              AS order_count,
                  COALESCE(SUM(total_amount), 0)::numeric    AS total_spent,
                  MAX(order_date)                            AS last_order_at
             FROM orders
            WHERE customer_id = $1 AND deleted_at IS NULL`,
          [customer.id],
        ),
      ]);

      const p = profileRows[0] || null;
      const t = orderTotals[0] || {};

      return {
        ok: true,
        message: 'Customer summary loaded.',
        data: {
          found: true,
          customer_id: customer.id,
          name: fullName(customer),
          phone,
          is_subscribed: !!customer.is_subscribed,
          status: customer.status || null,
          water_profile: p
            ? {
                preferred_container: p.preferred_container_type || null,
                preferred_delivery_day: p.preferred_delivery_day || null,
                auto_reorder: !!p.auto_reorder,
                credit_limit_php:
                  p.credit_limit != null ? round2(Number(p.credit_limit)) : null,
                refill_credit_balance_php: round2(
                  Number(p.refill_credit_earned || 0) - Number(p.refill_credit_used || 0),
                ),
              }
            : null,
          orders: {
            total: Number(t.order_count || 0),
            total_spent_php: round2(Number(t.total_spent || 0)),
            last_order_at: t.last_order_at || null,
          },
        },
      };
    },
  });

  /* ══════════════════════════════════════════════════════════
   * PRODUCTS
   * ══════════════════════════════════════════════════════════ */

  /* ── water.products.list ─────────────────────────────────── */
  register({
    name: 'water.products.list',
    description: 'List available water products and prices.',
    mutating: false,
    args: {},
    async handler() {
      const rows = await q(
        `SELECT id, name, description, price, jug_capacity_liters
           FROM products
          WHERE deleted_at IS NULL AND is_jug_product = 1
          ORDER BY price ASC`,
      );
      return {
        ok: true,
        message: `${rows.length} water products available.`,
        data: {
          products_count: rows.length,
          products: rows.map((p) => ({
            id: p.id,
            name: p.name,
            description: p.description,
            price_php: round2(Number(p.price)),
            capacity_liters: p.jug_capacity_liters
              ? Number(p.jug_capacity_liters)
              : null,
          })),
        },
      };
    },
  });
};


/* ══════════════════════════════════════════════════════════
 * HELPERS
 * ══════════════════════════════════════════════════════════ */

async function findCustomerByPhone(phone) {
  const rows = await q(
    `SELECT * FROM customers
      WHERE phone = $1 AND deleted_at IS NULL LIMIT 1`,
    [sanitizePhoneNumber(phone)],
  );
  return rows[0] || null;
}

async function findJugProduct(size) {
  const nameLike =
    size && String(size).toLowerCase().includes('1')
      ? '%1 gallon%'
      : '%5 gallon%';
  const rows = await q(
    `SELECT id, price FROM products
      WHERE name ILIKE $1 AND deleted_at IS NULL LIMIT 1`,
    [nameLike],
  );
  if (rows[0]) return rows[0];
  const anyJug = await q(
    `SELECT id, price FROM products
      WHERE is_jug_product = 1 AND deleted_at IS NULL LIMIT 1`,
  );
  return anyJug[0] || null;
}

async function upsertAddress(customerId, address, t) {
  const existing = await q(
    `SELECT id FROM addresses
      WHERE customer_id = $1 AND address ILIKE $2 AND deleted_at IS NULL
      LIMIT 1`,
    [customerId, `%${address}%`],
  );
  if (existing[0]) return existing[0].id;

  const addrId = id('addr');
  await q(
    `INSERT INTO addresses
       (id, customer_id, label, address, municipality, barangay,
        is_default, created_at, updated_at)
     VALUES ($1,$2,'SMS',$3,'Alayon','Alayon',0,$4,$4)`,
    [addrId, customerId, address, t],
  );
  return addrId;
}

function defaultPrice(size) {
  return size && String(size).toLowerCase().includes('1') ? 15 : 25;
}

function fullName(c) {
  return [c.first_name, c.last_name].filter(Boolean).join(' ') || 'Customer';
}