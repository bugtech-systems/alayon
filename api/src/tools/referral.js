// src/ai/tools/referral.js
'use strict';

import { q } from '../db.js';
import { id } from '../utils/ids.js';
import { sanitizePhoneNumber } from '../utils/helpers.js';

const now = () => Date.now();

/* ── Points policy ────────────────────────────────────────────
 * Centralized so the LLM's `message` and the DB writes agree.
 * Stored on customers.metadata.points = { balance, lifetime, history[] }.
 * The referrer is credited as soon as the friend's account is created
 * (i.e. this call). If you later want credit only after the friend's
 * first order, swap the credit call in `referral.create` for a call in
 * your order-completion handler. */
const POINTS = Object.freeze({
  REFERRER_REWARD: 100,
  REFEREE_WELCOME: 50,
});

export default ({ register }) => {
  /* ── referral.create ─────────────────────────────────────── */
  register({
    name: 'referral.create',
    description:
      'Submit an Alayon Refer a Friend entry. Creates a customer record for the friend if one ' +
      'does not already exist (no extra tables — points live on customers.metadata.points), ' +
      'records the referral, and credits referral points to the referrer immediately. ' +
      'The friend receives a welcome bonus on their new account. ' +
      'Fails if either phone is missing/invalid, the referrer account is not found, or the ' +
      'referrer has already referred the same friend phone number.',
    mutating: true,
    args: {
      referrer_contact_number: 'phone',
      friend_first_name: 'string',
      friend_last_name: 'string',
      friend_contact_number: 'phone',
    },
    async handler({ args = {} }) {
      const referrerPhone = sanitizePhoneNumber(
        args.referrer_contact_number || args.contact_number,
      );
      const friendPhone = sanitizePhoneNumber(args.friend_contact_number);

      if (!referrerPhone || !friendPhone) {
        return { ok: false, message: 'Both phone numbers are required.' };
      }
      if (referrerPhone === friendPhone) {
        return { ok: false, message: 'Your friend must have a different phone number.' };
      }

      const referrer = await findCustomer(referrerPhone);
      if (!referrer) {
        return {
          ok: false,
          message: 'I could not find your account with that number.',
          data: { found: false, phone: referrerPhone },
        };
      }

      // Reject duplicates before touching the friend/customer rows.
      const dup = await q(
        `SELECT id FROM orders
          WHERE customer_id = $1 AND deleted_at IS NULL
            AND metadata->>'kind' = 'referral'
            AND metadata->>'friend_contact_number' = $2
          LIMIT 1`,
        [referrer.id, friendPhone],
      );
      if (dup[0]) {
        return {
          ok: false,
          message: 'You have already referred this friend.',
          data: { existing_id: dup[0].id },
        };
      }

      const friendFirst = trimStr(args.friend_first_name);
      const friendLast = trimStr(args.friend_last_name);
      const friendName = [friendFirst, friendLast].filter(Boolean).join(' ') || 'your friend';

      // Upsert the friend as a customer. If they already exist we do NOT
      // overwrite their metadata or phone; we only fill in missing name
      // parts so they show up correctly in lists.
      const friend = await upsertFriend({
        phone: friendPhone,
        firstName: friendFirst,
        lastName: friendLast,
        referredBy: referrer.id,
      });

      const t = now();
      const orderId = id('ref');
      const ref = `RF-${t.toString(36).toUpperCase().slice(-6)}`;

      // 1) Record the referral order.
      await q(
        `INSERT INTO orders
           (id, customer_id, order_number, order_date, status, total_amount,
            order_quantity, metadata, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'pending',0,0,$5,$6,$6)`,
        [
          orderId,
          referrer.id,
          ref,
          t,
          JSON.stringify({
            kind: 'referral',
            referrer_contact_number: referrerPhone,
            friend_customer_id: friend.id,
            friend_first_name: friendFirst || null,
            friend_last_name: friendLast || null,
            friend_contact_number: friendPhone,
            reward_status: 'credited',
            reward_points: POINTS.REFERRER_REWARD,
            credited_at: t,
          }),
          t,
        ],
      );

      // 2) Credit the referrer.
      const referrerPoints = await creditPoints(referrer.id, POINTS.REFERRER_REWARD, {
        kind: 'referral_referrer',
        referral_id: orderId,
        reference: ref,
        friend_customer_id: friend.id,
        friend_phone: friendPhone,
      });

      // 3) Credit the friend's welcome bonus (only if their customer row
      //    was created in this call; do not double-award existing customers).
      let friendPoints = friend.pointsBefore;
      if (friend.created) {
        friendPoints = await creditPoints(friend.id, POINTS.REFEREE_WELCOME, {
          kind: 'referral_referee',
          referral_id: orderId,
          reference: ref,
          referrer_customer_id: referrer.id,
        });
      }

      return {
        ok: true,
        message:
          `Referral ${ref} recorded. ` +
          `You earned ${POINTS.REFERRER_REWARD} points ` +
          `(new balance: ${referrerPoints.balance}). ` +
          (friend.created
            ? `${friendName} was added as a customer and received a ${POINTS.REFEREE_WELCOME}-point welcome bonus ` +
              `(their balance: ${friendPoints.balance}). `
            : `${friendName} already had an account; no duplicate welcome bonus was awarded. `) +
          `Your friend's account will be reviewed when they place their first order.`,
        data: {
          referral_id: orderId,
          reference: ref,
          referrer: {
            customer_id: referrer.id,
            name: fullName(referrer),
            points_awarded: POINTS.REFERRER_REWARD,
            points_balance: referrerPoints.balance,
            points_lifetime: referrerPoints.lifetime,
          },
          friend: {
            customer_id: friend.id,
            name: friendName,
            contact_number: friendPhone,
            created: friend.created,
            points_awarded: friend.created ? POINTS.REFEREE_WELCOME : 0,
            points_balance: friendPoints.balance,
            points_lifetime: friendPoints.lifetime,
          },
          reward_status: 'credited',
          notes: [
            'Referral row is stored as an order with metadata.kind="referral".',
            'Points live on customers.metadata.points = { balance, lifetime, history[] }.',
            'No additional tables are used.',
            'Duplicate referrals for the same friend phone are rejected.',
          ],
        },
      };
    },
  });

  /* ── referral.list ───────────────────────────────────────── */
  register({
    name: 'referral.list',
    description:
      'List referral entries and current point totals for a customer. ' +
      'Returns every referral the customer has made, each friend\'s name, status, ' +
      'points awarded, and the customer\'s current points balance/lifetime.',
    mutating: false,
    args: { contact_number: 'phone' },
    async handler({ args = {} }) {
      const phone = sanitizePhoneNumber(args.contact_number || args.phone);
      if (!phone) return { ok: false, message: 'Contact number required.' };

      const customer = await findCustomer(phone);
      if (!customer) return { ok: false, message: 'Customer not found.' };

      const rows = await q(
        `SELECT id, order_number, status, metadata, created_at
           FROM orders
          WHERE customer_id = $1 AND deleted_at IS NULL
            AND metadata->>'kind' = 'referral'
          ORDER BY created_at DESC`,
        [customer.id],
      );

      const points = readPoints(customer.metadata);

      let pending = 0;
      let credited = 0;
      let totalAwarded = 0;
      const referrals = rows.map((r) => {
        const m = safeParse(r.metadata) || {};
        if (m.reward_status === 'credited') {
          credited += 1;
          totalAwarded += Number(m.reward_points || 0);
        } else {
          pending += 1;
        }
        return {
          reference: r.order_number,
          friend_name: [m.friend_first_name, m.friend_last_name]
            .filter(Boolean)
            .join(' '),
          friend_contact_number: m.friend_contact_number,
          reward_status: m.reward_status || 'pending',
          reward_points: Number(m.reward_points || 0),
          credited_at: m.credited_at || null,
          created_at: r.created_at,
        };
      });

      return {
        ok: true,
        message:
          `You have ${rows.length} referral(s) — ` +
          `${credited} credited, ${pending} pending. ` +
          `Points earned from referrals so far: ${totalAwarded}. ` +
          `Current points balance: ${points.balance} (lifetime: ${points.lifetime}).`,
        data: {
          customer_id: customer.id,
          total_referrals: rows.length,
          pending_rewards: pending,
          credited_rewards: credited,
          total_referral_points_awarded: totalAwarded,
          points: {
            balance: points.balance,
            lifetime: points.lifetime,
            recent_history: points.history.slice(-10),
          },
          referrals,
          notes: [
            'Points are read from customers.metadata.points.',
            'reward_points is the referrer reward credited for that referral.',
          ],
        },
      };
    },
  });
};

/* ── helpers ──────────────────────────────────────────────── */

async function findCustomer(phone) {
  const rows = await q(
    `SELECT * FROM customers WHERE phone = $1 AND deleted_at IS NULL LIMIT 1`,
    [phone],
  );
  return rows[0] || null;
}

/**
 * Create or locate the friend customer row.
 * Returns { id, created, pointsBefore: { balance, lifetime } }.
 * Never overwrites existing metadata; only fills in missing name parts.
 * Uses a single transaction-safe path:
 *   - SELECT existing by phone
 *   - INSERT if missing, ON CONFLICT (phone) DO NOTHING as a race guard
 *   - Re-SELECT to get the final row (whether we inserted or not)
 */
async function upsertFriend({ phone, firstName, lastName, referredBy }) {
  const existing = await findCustomer(phone);
  if (existing) {
    // Fill in missing name parts only.
    const patch = {};
    if (!existing.first_name && firstName) patch.first_name = firstName;
    if (!existing.last_name && lastName) patch.last_name = lastName;
    if (Object.keys(patch).length) {
      const keys = Object.keys(patch);
      const set = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
      const values = keys.map((k) => patch[k]);
      await q(
        `UPDATE customers SET ${set}, updated_at = $${keys.length + 2}
           WHERE id = $1 AND deleted_at IS NULL`,
        [existing.id, ...values, now()],
      );
    }
    const points = readPoints(existing.metadata);
    return { id: existing.id, created: false, pointsBefore: points };
  }

  const t = now();
  const customerId = id('cus');
  const metadata = {
    points: {
      balance: 0,
      lifetime: 0,
      history: [],
    },
    referred_by_customer_id: referredBy || null,
    referral_source: 'referral.create',
  };

  try {
    await q(
      `INSERT INTO customers
         (id, phone, first_name, last_name, status, metadata, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'active',$5,$6,$6)
       ON CONFLICT (phone) DO NOTHING`,
      [
        customerId,
        phone,
        firstName || null,
        lastName || null,
        JSON.stringify(metadata),
        t,
      ],
    );
  } catch (err) {
    // If the schema doesn't have a unique constraint on phone, ON CONFLICT
    // will throw. Fall back to a plain INSERT guarded by a re-check.
    const raced = await findCustomer(phone);
    if (raced) {
      const points = readPoints(raced.metadata);
      return { id: raced.id, created: false, pointsBefore: points };
    }
    await q(
      `INSERT INTO customers
         (id, phone, first_name, last_name, status, metadata, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'active',$5,$6,$6)`,
      [customerId, phone, firstName || null, lastName || null, JSON.stringify(metadata), t],
    );
  }

  const created = await findCustomer(phone);
  const points = readPoints(created?.metadata);
  return { id: created.id, created: true, pointsBefore: points };
}

/**
 * Add `delta` points to a customer and append a history entry.
 * Returns the updated { balance, lifetime }.
 *
 * Uses a read-modify-write with a version counter on metadata.points.version
 * so two concurrent credits don't clobber each other. If the row has been
 * updated by someone else between our read and write, we retry a few times.
 */
async function creditPoints(customerId, delta, context) {
  const amount = Math.max(0, Math.floor(Number(delta) || 0));
  for (let attempt = 0; attempt < 5; attempt++) {
    const rows = await q(
      `SELECT metadata FROM customers WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
      [customerId],
    );
    if (!rows[0]) {
      throw new Error(`customer ${customerId} not found while crediting points`);
    }
    const meta = safeParse(rows[0].metadata) || {};
    const points = normalizePoints(meta.points);
    const next = {
      balance: points.balance + amount,
      lifetime: points.lifetime + amount,
      version: (points.version || 0) + 1,
      history: [
        ...points.history.slice(-49), // keep last 50 entries
        {
          at: now(),
          delta: amount,
          balance_after: points.balance + amount,
          ...context,
        },
      ],
    };
    const nextMeta = { ...meta, points: next };

    // Optimistic concurrency: only update if version matches what we read.
    const updated = await q(
      `UPDATE customers
          SET metadata = $2, updated_at = $3
        WHERE id = $1
          AND deleted_at IS NULL
          AND COALESCE((metadata->'points'->>'version')::int, 0) = $4
        RETURNING 1`,
      [customerId, JSON.stringify(nextMeta), now(), points.version || 0],
    );
    if (updated.length) {
      return { balance: next.balance, lifetime: next.lifetime };
    }
    // Lost the race; retry with fresh data.
  }
  throw new Error(`could not credit points to customer ${customerId} after retries`);
}

function normalizePoints(raw) {
  const p = raw && typeof raw === 'object' ? raw : {};
  return {
    balance: Math.max(0, Math.floor(Number(p.balance) || 0)),
    lifetime: Math.max(0, Math.floor(Number(p.lifetime) || 0)),
    version: Math.max(0, Math.floor(Number(p.version) || 0)),
    history: Array.isArray(p.history) ? p.history : [],
  };
}

function readPoints(rawMetadata) {
  const meta = safeParse(rawMetadata) || rawMetadata || {};
  return normalizePoints(meta.points);
}

function fullName(c) {
  return [c.first_name, c.last_name].filter(Boolean).join(' ') || 'Customer';
}

function trimStr(v) {
  return typeof v === 'string' ? v.trim() || null : null;
}

function safeParse(s) {
  if (s == null) return null;
  if (typeof s === 'object') return s;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}