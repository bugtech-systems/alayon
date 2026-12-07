'use strict';

import { q } from '../db.js';
import { sanitizePhoneNumber } from '../utils/helpers.js';

export default ({ register }) => {
  register({
    name: 'account.summary',
    description: 'Return a factual account, subscription, balance, container, and last-order summary.',
    mutating: false,
    args: { contact_number: 'phone' },
    async handler({ args = {} } = {}) {
      const phone = sanitizePhoneNumber(args.contact_number || args.phone);
      if (!phone) return { ok: false, message: 'Contact number required.' };

      const rows = await q(
        `SELECT c.id, c.first_name, c.last_name, c.phone, c.email, c.is_subscribed,
                c.created_at,
                cwp.credit_limit, cwp.consumption_per_day,
                cwp.preferred_container_type, cwp.default_stocking_level
           FROM customers c
           LEFT JOIN customer_water_profiles cwp
                  ON cwp.customer_id = c.id AND cwp.deleted_at IS NULL
          WHERE c.phone = $1 AND c.deleted_at IS NULL
          LIMIT 1`,
        [phone]
      );
      const c = rows[0];
      if (!c) return { ok: false, message: 'I could not find an account with that number.',
                       data: { found: false } };

      const [orders, containers] = await Promise.all([
        q(
          `SELECT id, status, total_amount, order_quantity, order_date
             FROM orders WHERE customer_id = $1 AND deleted_at IS NULL
            ORDER BY order_date DESC LIMIT 1`,
          [c.id]
        ),
        q(
          `SELECT empty_jugs, refilled_jugs FROM inventory
            WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1`
        ),
      ]);

      return {
        ok: true,
        message: 'Account summary ready.',
        data: {
          customer_id: c.id,
          name: [c.first_name, c.last_name].filter(Boolean).join(' '),
          phone: c.phone,
          subscribed: !!c.is_subscribed,
          water_profile: {
            credit_limit: c.credit_limit,
            consumption_per_day: c.consumption_per_day,
            preferred_container_type: c.preferred_container_type,
            default_stocking_level: c.default_stocking_level,
          },
          last_order: orders[0] ?? null,
          inventory_snapshot: containers[0] ?? null,
        },
      };
    },
  });
};