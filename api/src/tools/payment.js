'use strict';
import { q } from '../db.js';
import { sanitizePhoneNumber, now, round2 } from '../utils/helpers.js';
import { id } from '../utils/ids.js';

export default ({ register }) => {
  register({
    name: 'payment.record',
    description: 'Record a completed customer payment.',
    mutating: true,
    required_args: ['contact_number', 'amount', 'method', 'reference'],
    args: { contact_number: 'phone', amount: 'number', method: 'string', reference: 'string' },
    async handler({ args = {} } = {}) {
      const phone = sanitizePhoneNumber(args.contact_number || args.phone);
      if (!phone) return { ok: false, message: 'Contact number required.' };
      const amount = Number(args.amount);
      if (!amount || amount <= 0) return { ok: false, message: 'Valid amount required.' };

      const rows = await q(
        `SELECT * FROM customers WHERE phone = $1 AND deleted_at IS NULL LIMIT 1`,
        [phone],
      );
      const c = rows[0];
      if (!c) return { ok: false, message: 'Customer not found.' };

      const t = now();
      const payId = id('pay');
      await q(
        `INSERT INTO payments
           (id, customer_id, amount, payment_method, payment_date, status,
            reference_number, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,'completed',$6,$5,$5)`,
        [payId, c.id, amount, args.method || 'cash', t, args.reference || null],
      );
      return {
        ok: true,
        message: `Bayad na PHP ${round2(amount)} ay naitala. Salamat!`,
        data: { payment_id: payId, amount_php: round2(amount), method: args.method || 'cash' },
      };
    },
  });
};
