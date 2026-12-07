'use strict';
import { q } from '../db.js';
import { sanitizePhoneNumber } from '../utils/helpers.js';

export default ({ register }) => {
  register({
    name: 'galoan.status',
    description: 'Check customer Galoan (container loan) balance.',
    mutating: false,
    args: { contact_number: 'phone' },
    async handler({ args = {} } = {}) {
      const phone = sanitizePhoneNumber(args.contact_number || args.phone);
      if (!phone) return { ok: false, message: 'Contact number required.' };
      const rows = await q(
        `SELECT o.id, o.order_number, o.status, o.total_amount
           FROM orders o
           JOIN customers c ON c.id = o.customer_id
          WHERE c.phone = $1 AND o.deleted_at IS NULL
            AND o.metadata->>'kind' = 'galoan'
          ORDER BY o.created_at DESC LIMIT 5`,
        [phone],
      );
      return {
        ok: true,
        message: rows.length
          ? `May ${rows.length} Galoan record(s) kayo.`
          : 'Wala kayong Galoan record.',
        data: { records: rows.map((r) => ({ number: r.order_number, status: r.status })) },
      };
    },
  });
};
