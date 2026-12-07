'use strict';

import { q } from '../db.js';

/**
 * Read-only reporting tools for admin AI callers.
 *
 * All date ranges are expressed as inclusive `from` to inclusive `to` at day
 * granularity, and translated into [from, to+1day) epoch-millisecond bounds
 * for SQL. Date strings are parsed with explicit formats (default
 * MM-DD-YYYY preferred, then YYYY-MM-DD, then DD-MM-YYYY, etc.). Callers can
 * pass `formats` to override the ordering or disambiguate.
 *
 * Boolean-ish columns (`is_subscribed`, `auto_reorder`) are cast to boolean in
 * SQL so the tools work whether the underlying column is `boolean`,
 * `integer` (0/1), or truthy text.
 *
 * Every tool returns:
 *   { ok: true,  message: <human/AI-readable summary>, data: <structured> }
 *   { ok: false, message: <what went wrong + how to fix>, data: <context> }
 *
 * The `message` field is written for an LLM: it states what was computed,
 * the resolved date window, and any notable caveats (e.g. soft-deleted rows
 * excluded, empty results, status filters applied). The `data` field is the
 * machine-usable payload.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

const DEFAULT_FORMATS = [
  'YYYY-MM-DDTHH:mm:ssZ',
  'YYYY-MM-DD HH:mm:ss',
  'YYYY-MM-DD',
  'MM-DD-YYYY',
  'DD-MM-YYYY',
  'MM/DD/YYYY',
  'DD/MM/YYYY',
  'YYYY/MM/DD',
];

/* SQL fragment that treats a column as truthy regardless of its underlying
 * type (boolean, integer 0/1, or text like 't'/'true'/'1'/'yes').
 * Using ::text + IN avoids cast errors on unexpected values. */
const truthy = (col) => `(${col})::text IN ('1','t','true','yes','y','on')`;

export default ({ register }) => {
  /* ---------------------------------------------------------------- */
  /* Tool: report.customers.summary                                    */
  /* ---------------------------------------------------------------- */
  register({
    name: 'report.customers.summary',
    description:
      'Admin-only customer count broken down by account status and subscription flag for a date range. ' +
      'Counts customers created within [from, to] inclusive (by created_at). Soft-deleted customers are excluded. ' +
      'Optionally filter by a single status value. ' +
      'Use this to answer questions like "how many new customers in March", "how many active vs inactive", ' +
      'or "how many subscribed customers signed up last week".',
    mutating: false,
    admin_only: true,
    args: {
      from: 'string',      // inclusive start date; empty = 30 days ago
      to: 'string',        // inclusive end date;   empty = now
      status: 'string',    // optional exact match on customers.status
      formats: 'string[]', // optional, e.g. ['MM-DD-YYYY']
    },
    handler: async ({ args = {} }) => {
      const range = dateRange(args);
      if (!range.ok) return range;

      const params = [range.from, range.to];
      const status = String(args.status || '').trim();
      const filter = status ? ` AND status = $3` : '';
      if (status) params.push(status);

      const rows = await q(
        `SELECT status,
                ${truthy('is_subscribed')} AS is_subscribed,
                COUNT(*)::int AS count
           FROM customers
          WHERE deleted_at IS NULL AND created_at >= $1 AND created_at < $2${filter}
          GROUP BY status, ${truthy('is_subscribed')}
          ORDER BY count DESC`,
        params,
      );

      const total = rows.reduce((sum, r) => sum + Number(r.count || 0), 0);
      const subscribed = rows.reduce(
        (sum, r) => sum + (r.is_subscribed ? Number(r.count || 0) : 0),
        0,
      );
      const byStatus = {};
      for (const r of rows) {
        byStatus[r.status] = (byStatus[r.status] || 0) + Number(r.count || 0);
      }

      const window = describeWindow(range);
      const filterNote = status ? ` Filtered to status="${status}".` : '';
      const emptyNote = total === 0 ? ' No matching customers were created in this window.' : '';

      return {
        ok: true,
        message:
          `Customer report for ${window}. ` +
          `Found ${total} customer(s) created in the window, ${subscribed} of which are subscribed ` +
          `(${pct(subscribed, total)}%).` +
          filterNote +
          emptyNote +
          ` Breakdown by status: ${formatCounts(byStatus)}. ` +
          `All timestamps are epoch milliseconds; ` +
          `range.from is inclusive, range.to is exclusive (set to end-of-day "${range.payload.to_iso}").`,
        data: {
          range: range.payload,
          status_filter: status || 'all',
          total,
          subscribed,
          subscribed_pct: pct(subscribed, total),
          by_status: byStatus,
          rows,
          notes: [
            'Soft-deleted customers (deleted_at IS NOT NULL) are excluded.',
            'created_at is used to determine inclusion in the window.',
            'is_subscribed is a snapshot of the current flag, not historical.',
          ],
        },
      };
    },
  });

  /* ---------------------------------------------------------------- */
  /* Tool: report.dashboard.summary                                    */
  /* ---------------------------------------------------------------- */
  register({
    name: 'report.dashboard.summary',
    description:
      'Admin-only compact dashboard metrics across customers, orders, payments, and water profiles for a date range. ' +
      'Customers/orders/payments are windowed by their respective created_at / order_date / payment_date; ' +
      'water-profile totals are current-state (not windowed). ' +
      'Payments are restricted to status="completed". ' +
      'Order amounts and payment amounts are returned as numeric in PHP with a rounded *_php helper. ' +
      'Use this for "how is the business doing this month" style questions.',
    mutating: false,
    admin_only: true,
    args: {
      from: 'string',
      to: 'string',
      formats: 'string[]',
    },
    handler: async ({ args = {} }) => {
      const range = dateRange(args);
      if (!range.ok) return range;

      const [from, to] = [range.from, range.to];
      const [customers, orders, payments, profiles] = await Promise.all([
        q(
          `SELECT COUNT(*)::int AS total,
                  COUNT(*) FILTER (WHERE ${truthy('is_subscribed')})::int AS subscribed
             FROM customers
            WHERE deleted_at IS NULL AND created_at >= $1 AND created_at < $2`,
          [from, to],
        ),
        q(
          `SELECT COUNT(*)::int AS total,
                  COALESCE(SUM(total_amount), 0)::numeric AS amount,
                  COUNT(*) FILTER (WHERE status IN ('pending','ready','out_for_delivery'))::int AS open
             FROM orders
            WHERE deleted_at IS NULL AND order_date >= $1 AND order_date < $2`,
          [from, to],
        ),
        q(
          `SELECT COUNT(*)::int AS total,
                  COALESCE(SUM(amount), 0)::numeric AS amount
             FROM payments
            WHERE deleted_at IS NULL AND payment_date >= $1 AND payment_date < $2
              AND status = 'completed'`,
          [from, to],
        ),
        q(
          `SELECT COUNT(*)::int AS total,
                  COUNT(*) FILTER (WHERE ${truthy('auto_reorder')})::int AS auto_reorder
             FROM customer_water_profiles
            WHERE deleted_at IS NULL`,
          [],
        ),
      ]);

      const c = customers[0] || { total: 0, subscribed: 0 };
      const o = money(orders[0] || { total: 0, amount: 0, open: 0 }, 'amount');
      const p = money(payments[0] || { total: 0, amount: 0 }, 'amount');
      const w = profiles[0] || { total: 0, auto_reorder: 0 };

      const window = describeWindow(range);
      return {
        ok: true,
        message:
          `Dashboard summary for ${window}. ` +
          `Customers created: ${c.total} (${c.subscribed} subscribed, ${pct(c.subscribed, c.total)}%). ` +
          `Orders placed: ${o.total} totaling ${o.amount_php} PHP, ${o.open} still open ` +
          `(pending/ready/out_for_delivery). ` +
          `Completed payments: ${p.total} totaling ${p.amount_php} PHP ` +
          `(average ${avg(p.amount_php, p.total)} PHP per payment). ` +
          `Water profiles (current, not windowed): ${w.total} total, ${w.auto_reorder} with auto-reorder on. ` +
          `All amounts are PHP rounded to 2 decimals. Order amount = sum(total_amount); ` +
          `payment amount = sum(amount) of status="completed" only.`,
        data: {
          range: range.payload,
          customers: c,
          orders: o,
          payments: p,
          water_profiles: w,
          notes: [
            'Customers windowed by created_at; orders by order_date; payments by payment_date.',
            'Only status="completed" payments are counted in the payments aggregate.',
            'Order "open" counts statuses pending, ready, out_for_delivery.',
            'water_profiles is current-state and NOT windowed by the requested range.',
            'Soft-deleted rows are excluded everywhere.',
            'Boolean-ish columns (is_subscribed, auto_reorder) are normalised in SQL so 0/1 integers work.',
          ],
        },
      };
    },
  });

  /* ---------------------------------------------------------------- */
  /* Tool: report.orders.summary                                       */
  /* ---------------------------------------------------------------- */
  register({
    name: 'report.orders.summary',
    description:
      'Admin-only order count, revenue (sum of total_amount), and status breakdown for a date range. ' +
      'Orders are windowed by order_date. Soft-deleted orders are excluded. ' +
      'Optionally filter by a single status value. ' +
      'Use this for "how many orders in Q1", "revenue by status", "how many canceled this month", etc.',
    mutating: false,
    admin_only: true,
    args: {
      from: 'string',
      to: 'string',
      status: 'string',
      formats: 'string[]',
    },
    handler: async ({ args = {} }) => {
      const range = dateRange(args);
      if (!range.ok) return range;

      const params = [range.from, range.to];
      const status = String(args.status || '').trim();
      const filter = status ? ` AND status = $3` : '';
      if (status) params.push(status);

      const rawRows = await q(
        `SELECT status, COUNT(*)::int AS count,
                COALESCE(SUM(total_amount), 0)::numeric AS amount
           FROM orders
          WHERE deleted_at IS NULL AND order_date >= $1 AND order_date < $2${filter}
          GROUP BY status
          ORDER BY count DESC`,
        params,
      );
      const rows = rawRows.map((row) => money(row, 'amount'));

      const totalCount = rows.reduce((s, r) => s + Number(r.count || 0), 0);
      const totalAmount = round2(rows.reduce((s, r) => s + Number(r.amount_php || 0), 0));
      const byStatus = {};
      const amountByStatus = {};
      for (const r of rows) {
        byStatus[r.status] = Number(r.count || 0);
        amountByStatus[r.status] = Number(r.amount_php || 0);
      }

      const window = describeWindow(range);
      const filterNote = status ? ` Filtered to status="${status}".` : '';
      const emptyNote = totalCount === 0 ? ' No matching orders were placed in this window.' : '';

      return {
        ok: true,
        message:
          `Order report for ${window}. ` +
          `${totalCount} order(s) totaling ${totalAmount} PHP.` +
          filterNote +
          emptyNote +
          ` Count by status: ${formatCounts(byStatus)}. ` +
          `Revenue by status: ${formatAmounts(amountByStatus)} PHP. ` +
          `Order amount is sum(total_amount), PHP rounded to 2 decimals. ` +
          `Inclusion is by order_date (not created_at).`,
        data: {
          range: range.payload,
          status_filter: status || 'all',
          total_count: totalCount,
          total_amount_php: totalAmount,
          by_status: byStatus,
          amount_by_status_php: amountByStatus,
          rows,
          notes: [
            'Soft-deleted orders are excluded.',
            'Inclusion is determined by order_date.',
            'Amounts are sum(total_amount) rounded to 2 decimals (PHP).',
          ],
        },
      };
    },
  });

  /* ---------------------------------------------------------------- */
  /* Tool: report.payments.summary                                     */
  /* ---------------------------------------------------------------- */
  register({
    name: 'report.payments.summary',
    description:
      'Admin-only completed-payment count, amount, and payment-method breakdown for a date range. ' +
      'Only status="completed" payments are counted; payments are windowed by payment_date. ' +
      'Soft-deleted payments are excluded. ' +
      'Optionally filter by a single payment_method value. ' +
      'Use this for "how much did we collect this month", "breakdown by method", etc.',
    mutating: false,
    admin_only: true,
    args: {
      from: 'string',
      to: 'string',
      method: 'string',
      formats: 'string[]',
    },
    handler: async ({ args = {} }) => {
      const range = dateRange(args);
      if (!range.ok) return range;

      const params = [range.from, range.to];
      const method = String(args.method || '').trim();
      const filter = method ? ` AND payment_method = $3` : '';
      if (method) params.push(method);

      const rawRows = await q(
        `SELECT payment_method AS method, COUNT(*)::int AS count,
                COALESCE(SUM(amount), 0)::numeric AS amount
           FROM payments
          WHERE deleted_at IS NULL AND payment_date >= $1 AND payment_date < $2
            AND status = 'completed'${filter}
          GROUP BY payment_method
          ORDER BY amount DESC`,
        params,
      );
      const rows = rawRows.map((row) => money(row, 'amount'));

      const totalCount = rows.reduce((s, r) => s + Number(r.count || 0), 0);
      const totalAmount = round2(rows.reduce((s, r) => s + Number(r.amount_php || 0), 0));
      const byMethod = {};
      const amountByMethod = {};
      for (const r of rows) {
        byMethod[r.method] = Number(r.count || 0);
        amountByMethod[r.method] = Number(r.amount_php || 0);
      }

      const window = describeWindow(range);
      const filterNote = method ? ` Filtered to method="${method}".` : '';
      const emptyNote =
        totalCount === 0 ? ' No completed payments were recorded in this window.' : '';

      return {
        ok: true,
        message:
          `Payment report for ${window}. ` +
          `${totalCount} completed payment(s) totaling ${totalAmount} PHP ` +
          `(average ${avg(totalAmount, totalCount)} PHP per payment).` +
          filterNote +
          emptyNote +
          ` Count by method: ${formatCounts(byMethod)}. ` +
          `Amount by method: ${formatAmounts(amountByMethod)} PHP. ` +
          `Only status="completed" payments are included; inclusion is by payment_date.`,
        data: {
          range: range.payload,
          method_filter: method || 'all',
          total_count: totalCount,
          total_amount_php: totalAmount,
          average_amount_php: Number(avg(totalAmount, totalCount)),
          by_method: byMethod,
          amount_by_method_php: amountByMethod,
          rows,
          notes: [
            'Only status="completed" payments are counted.',
            'Inclusion is determined by payment_date.',
            'Soft-deleted payments are excluded.',
            'Amounts are sum(amount) rounded to 2 decimals (PHP).',
          ],
        },
      };
    },
  });

  /* ---------------------------------------------------------------- */
  /* Tool: report.water_profiles.summary                               */
  /* ---------------------------------------------------------------- */
  register({
    name: 'report.water_profiles.summary',
    description:
      'Admin-only current-state summary of customer water profiles: total profiles, how many have ' +
      'auto-reorder enabled, and a breakdown by preferred_container_type. ' +
      'This tool is NOT windowed by date — it reflects live state. ' +
      'Soft-deleted profiles are excluded. ' +
      'Use this for "how many customers have auto-reorder", "container preference mix", etc.',
    mutating: false,
    admin_only: true,
    args: {},
    handler: async () => {
      const rows = await q(
        `SELECT preferred_container_type AS container, COUNT(*)::int AS count
           FROM customer_water_profiles
          WHERE deleted_at IS NULL
          GROUP BY preferred_container_type
          ORDER BY count DESC`,
      );
      const totals = await q(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE ${truthy('auto_reorder')})::int AS auto_reorder
           FROM customer_water_profiles
          WHERE deleted_at IS NULL`,
      );

      const t = totals[0] || { total: 0, auto_reorder: 0 };
      const byContainer = {};
      for (const r of rows) byContainer[r.container] = Number(r.count || 0);

      const emptyNote = t.total === 0 ? ' No water profiles exist yet.' : '';

      return {
        ok: true,
        message:
          `Water profile summary (current state, not date-windowed). ` +
          `${t.total} active profile(s); ${t.auto_reorder} have auto-reorder enabled ` +
          `(${pct(t.auto_reorder, t.total)}%).` +
          emptyNote +
          ` Preferred container breakdown: ${formatCounts(byContainer)}. ` +
          `Soft-deleted profiles are excluded. This data does not change with from/to.`,
        data: {
          windowed: false,
          totals: t,
          auto_reorder_pct: pct(t.auto_reorder, t.total),
          by_container: byContainer,
          rows,
          notes: [
            'Current state; not filtered by a date range.',
            'Soft-deleted profiles are excluded.',
            'auto_reorder is normalised in SQL so 0/1 integers work.',
          ],
        },
      };
    },
  });
};

/* ================================================================== */
/* Date range parsing                                                  */
/* ================================================================== */

/**
 * Resolve from/to into epoch-ms and return an envelope.
 *   Success: { ok: true, from, to, payload }
 *   Failure: { ok: false, message, data }
 *
 * `to` in the payload is EXCLUSIVE (end-of-day + 1ms), so SQL uses
 * `created_at >= $1 AND created_at < $2`.
 */
function dateRange(args) {
  const now = Date.now();
  const { formats, explicit } = normalizeFormats(args.formats);

  const fromRes = parseDate(args.from, now - 30 * DAY_MS, formats, explicit, 'from');
  if (!fromRes.ok) return fromRes;

  const toRes = parseDate(args.to, now, formats, explicit, 'to');
  if (!toRes.ok) return toRes;

  const from = fromRes.ms;
  const to = toRes.ms + DAY_MS;

  const payload = {
    from,
    to,
    from_iso: new Date(from).toISOString(),
    to_iso: new Date(to - 1).toISOString(),
    from_local: formatDisplay(from),
    to_local: formatDisplay(to - 1),
  };
  return { ok: true, from, to: Math.max(to, from + 1), payload };
}

function normalizeFormats(value) {
  if (Array.isArray(value) && value.length) {
    return { formats: value.map(String), explicit: true };
  }
  if (typeof value === 'string' && value.trim()) {
    return {
      formats: value.split(',').map((s) => s.trim()).filter(Boolean),
      explicit: true,
    };
  }
  return { formats: DEFAULT_FORMATS, explicit: false };
}

function parseDate(value, fallback, formats, explicitFormats, field) {
  if (value == null || value === '') return { ok: true, ms: fallback };

  const asNumber = Number(value);
  if (Number.isFinite(asNumber)) {
    return { ok: true, ms: asNumber < 1e12 ? asNumber * 1000 : asNumber };
  }

  const str = String(value).trim();

  const hits = [];
  for (let idx = 0; idx < formats.length; idx++) {
    const fmt = formats[idx];
    const parsed = parseWithFormat(str, fmt);
    if (parsed != null) hits.push({ format: fmt, ms: parsed, idx });
  }

  if (hits.length === 0) {
    if (/^\d{4}-\d{2}-\d{2}T/.test(str)) {
      const iso = Date.parse(str);
      if (Number.isFinite(iso)) return { ok: true, ms: iso };
    }
    return {
      ok: false,
      message:
        `Could not parse "${field}" date "${value}". ` +
        `Try YYYY-MM-DD, or pass formats like ["MM-DD-YYYY"] to specify the expected format.`,
      data: {
        field,
        value,
        expected_formats: formats,
        hint: 'Numeric epoch (seconds or ms) is also accepted.',
      },
    };
  }

  const distinctMs = new Set(hits.map((h) => h.ms));
  if (distinctMs.size > 1) {
    if (explicitFormats) {
      const candidates = hits.map((h) => ({
        format: h.format,
        ms: h.ms,
        date: formatDisplay(h.ms),
      }));
      return {
        ok: false,
        message:
          `"${field}" date "${value}" is ambiguous across the supplied formats: ` +
          candidates.map((c) => `${c.format} → ${c.date}`).join(', ') +
          `. Pass only the formats you want, in priority order.`,
        data: { field, value, candidates },
      };
    }
    // Default formats: caller's intent -> first in list wins.
    hits.sort((a, b) => a.idx - b.idx);
  }

  return { ok: true, ms: hits[0].ms };
}

const TOKENS = [
  ['YYYY', '(?<Y>\\d{4})'],
  ['MM', '(?<M>\\d{1,2})'],
  ['DD', '(?<D>\\d{1,2})'],
  ['HH', '(?<H>\\d{1,2})'],
  ['mm', '(?<m>\\d{1,2})'],
  ['ss', '(?<S>\\d{1,2})'],
  ['Z', '(?<Z>Z|[+-]\\d{2}:?\\d{2})'],
];

function parseWithFormat(input, format) {
  let pattern = '';
  let i = 0;
  while (i < format.length) {
    let advanced = false;
    for (const [tok, re] of TOKENS) {
      if (format.startsWith(tok, i)) {
        pattern += re;
        i += tok.length;
        advanced = true;
        break;
      }
    }
    if (!advanced) {
      pattern += format[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      i++;
    }
  }

  const m = new RegExp('^' + pattern + '$').exec(input);
  if (!m) return null;

  const g = m.groups ?? {};
  const year = g.Y != null ? Number(g.Y) : 1970;
  const month = g.M != null ? Number(g.M) : 1;
  const day = g.D != null ? Number(g.D) : 1;
  const hour = g.H != null ? Number(g.H) : 0;
  const minute = g.m != null ? Number(g.m) : 0;
  const second = g.S != null ? Number(g.S) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  if (g.Z) {
    const isoish =
      `${year}-${pad2(month)}-${pad2(day)}` +
      `T${pad2(hour)}:${pad2(minute)}:${pad2(second)}${g.Z}`;
    const ms = Date.parse(isoish);
    return Number.isFinite(ms) ? ms : null;
  }

  const ms = new Date(year, month - 1, day, hour, minute, second).getTime();
  if (!Number.isFinite(ms)) return null;

  const d = new Date(ms);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
    return null;
  }
  return ms;
}

/* ================================================================== */
/* Formatting helpers                                                  */
/* ================================================================== */

const pad2 = (n) => String(n).padStart(2, '0');

function formatDisplay(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function describeWindow(range) {
  const { from_local, to_local } = range.payload;
  return from_local === to_local ? from_local : `${from_local} to ${to_local}`;
}

function money(row, key) {
  const { [key]: amount, ...rest } = row;
  return { ...rest, [`${key}_php`]: round2(amount) };
}

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function pct(part, whole) {
  const w = Number(whole) || 0;
  if (w === 0) return 0;
  return Math.round((Number(part) / w) * 1000) / 10;
}

function avg(total, count) {
  const c = Number(count) || 0;
  if (c === 0) return 0;
  return round2(Number(total) / c);
}

function formatCounts(obj) {
  const keys = Object.keys(obj);
  if (keys.length === 0) return '(none)';
  return keys.map((k) => `${k}=${obj[k]}`).join(', ');
}

function formatAmounts(obj) {
  const keys = Object.keys(obj);
  if (keys.length === 0) return '(none)';
  return keys.map((k) => `${k}=${round2(obj[k])}`).join(', ');
}