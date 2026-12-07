'use strict';

import { q } from '../db.js';
import { sanitizePhoneNumber } from '../utils/helpers.js';
import { id } from '../utils/ids.js';

const now = () => Date.now();

const SUBSCRIPTION_SLOTS = [
  'first_name', 'last_name', 'contact_number', 'phone', 'name',
  'subscribe', 'subscription', 'terms_agreed',
];

const POST_SUBSCRIBE_INTENT = 'alayon_help';

export default ({ register }) => {
  register({
    name: 'subscription.create',
    description: 'Subscribe a customer with name and phone number.',
    mutating: true,
    args: { first_name: 'string', last_name: 'string', contact_number: 'phone' },
    async handler({ args = {}, session } = {}) {
      const first_name = (args.first_name || '').trim();
      const last_name = (args.last_name || '').trim();
      const phone = sanitizePhoneNumber(args.contact_number || args.phone);

      if (!first_name || !last_name || !phone) {
        return { ok: false, message: 'First name, last name, and phone are required.' };
      }

      const t = now();
      const existing = await q(
        `SELECT * FROM customers WHERE phone = $1 AND deleted_at IS NULL LIMIT 1`,
        [phone]
      );

      let customerId;
      let reSubscribed = false;
      let message;

      if (existing[0]) {
        const c = existing[0];
        customerId = c.id;
        reSubscribed = true;
        await q(
          `UPDATE customers
              SET is_subscribed = 1,
                  first_name = COALESCE(NULLIF($1,''), first_name),
                  last_name  = COALESCE(NULLIF($2,''), last_name),
                  updated_at = $3
            WHERE id = $4`,
          [first_name, last_name, t, c.id]
        );
        message = `Welcome back, ${first_name}. Your Alayon subscription is active.`;
      } else {
        customerId = id('cus');
        await q(
          `INSERT INTO customers
             (id, first_name, last_name, phone, status, is_subscribed, created_at, updated_at)
           VALUES ($1,$2,$3,$4,'active',1,$5,$5)`,
          [customerId, first_name, last_name, phone, t]
        );
        message = `Welcome to Alayon, ${first_name}. Your subscription is active.`;
      }

      const sessionId = session?.id ?? null;
      let updatedSession = null;
      if (sessionId) {
        const result = await q(
          `UPDATE ai_sessions
              SET customer_id     = COALESCE(customer_id, $2),
                  contact_number  = COALESCE(contact_number, $3),
                  current_intent  = $4,
                  current_scope   = NULL,
                  prev_intent     = NULL,
                  awaiting        = NULL,
                  pending_action  = NULL,
                  last_stage      = NULL,
                  slots           = (slots - $5::text[]),
                  flow_state      = jsonb_build_object(
                                      'completed', '[]'::jsonb,
                                      'entered_at', $6,
                                      'last_reply', NULL
                                    ),
                  recent_replies  = '{}'::text[],
                  last_active_at  = $6,
                  updated_at      = $6
            WHERE id = $1 AND deleted_at IS NULL
            RETURNING *`,
          [sessionId, customerId, phone, POST_SUBSCRIBE_INTENT, SUBSCRIPTION_SLOTS, t]
        );
        updatedSession = result?.[0] ?? null;
      }

      return {
        ok: true,
        message,
        data: {
          customer_id: customerId,
          re_subscribed: reSubscribed,
          contact_number: phone,
          first_name,
          last_name,
          is_subscribed: true,
          session_id: updatedSession?.id || sessionId || null,
          current_intent: POST_SUBSCRIBE_INTENT,
        },
      };
    },
  });

  register({
    name: 'subscription.stop',
    description: 'Unsubscribe a customer.',
    mutating: true,
    args: { contact_number: 'phone' },
    async handler({ args = {} } = {}) {
      const phone = sanitizePhoneNumber(args.contact_number || args.phone);
      if (!phone) return { ok: false, message: 'Contact number required.' };

      const rows = await q(
        `SELECT id, first_name, is_subscribed FROM customers
          WHERE phone = $1 AND deleted_at IS NULL LIMIT 1`,
        [phone]
      );
      const c = rows[0];
      if (!c) {
        return { ok: false, message: 'I could not find your account with that number.',
                 data: { found: false, phone } };
      }

      await q(
        `UPDATE customers SET is_subscribed = 0, updated_at = $1 WHERE id = $2`,
        [now(), c.id]
      );

      return {
        ok: true,
        message: `${c.first_name || 'You'} have been unsubscribed from Alayon messages. You can re-subscribe anytime.`,
        data: { customer_id: c.id, is_subscribed: false, contact_number: phone, first_name: c.first_name || null },
      };
    },
  });

  register({
    name: 'subscription.status',
    description: 'Check whether a phone number is subscribed.',
    mutating: false,
    args: { contact_number: 'phone' },
    async handler({ args = {} } = {}) {
      const phone = sanitizePhoneNumber(args.contact_number || args.phone);
      if (!phone) return { ok: false, message: 'Contact number required.' };

      const rows = await q(
        `SELECT id, first_name, last_name, is_subscribed
           FROM customers WHERE phone = $1 AND deleted_at IS NULL LIMIT 1`,
        [phone]
      );
      const c = rows[0];

      return !c
        ? { ok: true, message: 'Not subscribed.',
            data: { subscribed: false, contact_number: phone } }
        : {
            ok: true,
            message: c.is_subscribed ? 'Subscribed.' : 'Not subscribed.',
            data: {
              customer_id: c.id,
              name: [c.first_name, c.last_name].filter(Boolean).join(' '),
              subscribed: !!c.is_subscribed,
              contact_number: phone,
            },
          };
    },
  });

  register({
    name: 'subscription.terms',
    description: 'Return the current subscription terms text.',
    mutating: false,
    args: {},
    async handler() {
      return {
        ok: true,
        message: 'Subscription terms retrieved.',
        data: {
          terms: [
            'By subscribing, you allow Alayon to use your data to train the Alayon AI model.',
            'Alayon AI can make mistakes, so answers are for reference only.',
            'Your data is handled under the Alayon Privacy Policy.',
            'Standard terms of use apply.',
          ],
          version: 'v1',
        },
      };
    },
  });
};