'use strict';
import { q } from '../db.js';
import { sanitizePhoneNumber } from '../utils/helpers.js';

export default ({ register }) => {
  register({
    name: 'container.status',
    description: 'Show how many containers are currently borrowed vs returned.',
    mutating: false,
    args: { contact_number: 'phone' },
    async handler({ args = {} } = {}) {
      const phone = sanitizePhoneNumber(args.contact_number || args.phone);
      if (!phone) return { ok: false, message: 'Contact number required.' };
      const c = (await q(
        `SELECT * FROM customers WHERE phone = $1 AND deleted_at IS NULL LIMIT 1`, [phone],
      ))[0];
      if (!c) return { ok: false, message: 'Customer not found.' };

      const rows = await q(
        `SELECT COALESCE(SUM(order_quantity),0)::int AS delivered,
                COALESCE(SUM(retrieved_cans),0)::int AS returned
           FROM orders
          WHERE customer_id = $1 AND deleted_at IS NULL
            AND status IN ('completed','delivered')`,
        [c.id],
      );
      const delivered = Number(rows[0]?.delivered || 0);
      const returned = Number(rows[0]?.returned || 0);
      const owed = Math.max(0, delivered - returned);
      return {
        ok: true,
        message: owed > 0
          ? `May ${owed} containers pa kayong hindi naisasauli.`
          : 'Wala kayong containers na kailangan isauli. Salamat!',
        data: { delivered, returned, owed },
      };
    },
  });
};
