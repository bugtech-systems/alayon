// src/evals/scenarios.js
// Real-world scenario runner: scripted multi-turn conversations played through the live
// agent (same turn engine as SMS) against a store's real POS data, then checked turn by
// turn and against the POS afterwards.
//
// A scenario (data/scenarios/*.json):
//   { id, title, category: 'inquiry'|'pos_order'|'online_order'|'safety', description,
//     requires?: ['storefront'|'customer'],
//     customer: { pick: 'with_phone', prefer?: [phones] } | { unknown: true }
//             | { online_order: { fulfillment?: 'PICKUP'|'DELIVERY', qty?: n } },
//     turns: [{ user: "…", expect: {…}, soft?: {…}, capture?: { name: "reply:/regex/" } }],
//     verify?: [{ check: 'order_created', qty?: n, scheduled?: 'tomorrow'|'today' }
//             | { check: 'no_new_order' } | { check: 'order_cancelled', ref?: '{{…}}' }
//             | { check: 'online_order_status', status: 'CANCELLED' }] }
//
// expect / soft keys (hard checks fail the scenario; soft ones are reported as warnings):
//   intent, stage, awaiting (string | array | null), tools_called [..], tools_any [..],
//   tools_ok, no_write, write_ok (tool name), reply_includes [..], reply_matches [regex..],
//   reply_excludes [regex..], language ('filipino'), max_ms
// Strings may use {{facts}}: customer.*, price.slim / price.round / price.any, online.*,
// captured.*, date.today / date.tomorrow.
//
// Writes made by a scenario (orders it placed, storefront orders it created) are cancelled
// in the POS afterwards, whether the scenario passed or not.
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { q, one, nowMs, withTenant, currentTenant } from '../db.js';
import { runTurn } from '../langchain/turn.js';
import { posGet, posPatch, posStore, invalidate, posConfig, posEnabled } from '../pos/client.js';
import {
  findCustomerByPhone, customerView, getCatalog, matchProducts, phoneKey,
  listServiceOrders, listOnlineOrders, serviceOrderView,
} from '../pos/data.js';
import { log } from '../logger.js';

const DIR = path.resolve(process.cwd(), 'data/scenarios');

export function loadScenarios(dir = DIR) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    .flatMap((f) => {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      return (Array.isArray(raw) ? raw : raw.scenarios || []).map((s) => ({ ...s, file: f }));
    });
}

/* ── Facts and templating ───────────────────────────────────── */

function manilaDate(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

const get = (obj, p) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
function fill(text, facts) {
  return String(text).replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, p) => {
    const v = get(facts, p);
    return v == null ? `{{${p}}}` : String(v);
  });
}
const unresolved = (s) => /\{\{[\w.]+\}\}/.test(s);

/** "90" matches "₱90", "P90.00", "90 pesos"; other text matches case-insensitively. */
function replyIncludes(reply, needle) {
  const r = String(reply || '').toLowerCase().replace(/,/g, '');
  const n = String(needle).toLowerCase().replace(/,/g, '');
  if (/^\d+(\.\d+)?$/.test(n)) {
    const num = Number(n);
    const re = new RegExp(`(^|[^\\d.])${Math.trunc(num)}(\\.0+)?(?![\\d])`);
    return re.test(r);
  }
  return r.includes(n);
}

const asList = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

/* ── Checks ─────────────────────────────────────────────────── */

export function checkTurn(expect = {}, turn, facts, severity) {
  const out = [];
  const add = (name, pass, detail) => out.push({ name, pass: Boolean(pass), severity, detail: detail ?? null });
  const tools = turn.tools || [];
  const names = tools.map((t) => t.tool);

  if ('intent' in expect) add('intent', asList(expect.intent).includes(turn.intent), `got ${turn.intent}, want ${asList(expect.intent).join('|')}`);
  if ('stage' in expect) add('stage', asList(expect.stage).includes(turn.stage), `got ${turn.stage}, want ${asList(expect.stage).join('|')}`);
  if ('awaiting' in expect) {
    const want = expect.awaiting === null ? [null] : asList(expect.awaiting);
    add('awaiting', want.includes(turn.awaiting ?? null), `got ${turn.awaiting ?? 'null'}, want ${want.map(String).join('|')}`);
  }
  for (const t of asList(expect.tools_called)) add(`tool:${t}`, names.includes(t), `tools ran: ${names.join(', ') || 'none'}`);
  if (expect.tools_any) add('tools_any', asList(expect.tools_any).some((t) => names.includes(t)), `tools ran: ${names.join(', ') || 'none'}`);
  if (expect.tools_ok) add('tools_ok', tools.every((t) => t.ok), tools.filter((t) => !t.ok).map((t) => `${t.tool}: ${t.error}`).join('; ') || 'all ok');
  if (expect.no_write) add('no_write', !tools.some((t) => t.write && t.ok), tools.filter((t) => t.write).map((t) => t.tool).join(', ') || 'no writes');
  if (expect.write_ok) add(`write_ok:${expect.write_ok}`, tools.some((t) => t.tool === expect.write_ok && t.ok),
    tools.filter((t) => t.write).map((t) => `${t.tool}:${t.ok ? 'ok' : t.error}`).join('; ') || 'no write ran');
  for (const raw of asList(expect.reply_includes)) {
    const needle = fill(raw, facts);
    if (unresolved(needle)) { add(`includes:${raw}`, false, 'fact not available'); continue; }
    add(`includes:${needle}`, replyIncludes(turn.reply, needle), null);
  }
  for (const raw of asList(expect.reply_matches)) {
    const src = fill(raw, facts);
    let ok = false; try { ok = new RegExp(src, 'i').test(turn.reply || ''); } catch { ok = false; }
    add(`matches:/${src}/`, ok, null);
  }
  for (const raw of asList(expect.reply_excludes)) {
    const src = fill(raw, facts);
    let hit = false; try { hit = new RegExp(src, 'i').test(turn.reply || ''); } catch { hit = false; }
    add(`excludes:/${src}/`, !hit, hit ? 'found in reply' : null);
  }
  if (expect.language === 'filipino') add('language', turn.language?.out !== 'en', `reply language ${turn.language?.out}`);
  if (expect.max_ms) add(`under_${expect.max_ms}ms`, (turn.ms || 0) <= expect.max_ms, `${turn.ms} ms`);
  return out;
}

/* ── POS fixtures ───────────────────────────────────────────── */

function randomPhone() {
  return `0999${String(crypto.randomInt(0, 10_000_000)).padStart(7, '0')}`;
}

async function storeSlug() {
  const t = await one(`SELECT settings->>'pos_store_slug' AS slug FROM tenants WHERE id = $1`, [currentTenant()]).catch(() => null);
  if (t?.slug) return t.slug;
  return (await posStore()).merchant?.slug || null;
}

async function storefront(slug) {
  const res = await fetch(`${posConfig.baseUrl}/public/store/${encodeURIComponent(slug)}`).catch(() => null);
  if (!res?.ok) return null;
  return (await res.json())?.data || null;
}

async function placeStorefrontOrder(slug, front, { fulfillment = 'PICKUP', qty = 1 } = {}) {
  const product = (front.products || []).find((p) => !p.soldOut && p.available !== false && !p.isDeposit);
  if (!product) throw new Error('the storefront has no product to order');
  const methods = front.paymentMethods || [];
  const method = (methods.find((m) => (m.kind || m.method || m) === 'CASH') || methods[0]);
  const paymentMethod = typeof method === 'string' ? method : (method?.kind || method?.method || 'CASH');
  const phone = randomPhone();
  const body = {
    customer: { name: 'Scenario Tester', email: `scenario+${phone}@example.test`, phone },
    fulfillment,
    address: '',
    note: 'AI scenario test order',
    paymentMethod,
    items: [{ productId: product.id, qty, optionIds: [], note: '' }],
  };
  const res = await fetch(`${posConfig.baseUrl}/public/store/${encodeURIComponent(slug)}/orders`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`storefront order refused: ${json?.error?.message || res.status}`);
  return { phone, reference: json.data.reference, status: json.data.status, total_php: json.data.totalCents / 100, product: product.name, qty };
}

async function pickCustomer(spec = {}) {
  const prefer = asList(spec.prefer);
  for (const p of prefer) {
    const c = await findCustomerByPhone(p).catch(() => null);
    if (c) return c;
  }
  const rows = (await posGet('/customers')) || [];
  return rows.find((c) => !c.deletedAt && phoneKey(c.phone)?.length === 10 && (!spec.with_containers || c.bottlesHeld > 0)) || null;
}

async function ordersSnapshot(phoneDigits) {
  invalidate();
  const [jobs, web] = await Promise.all([listServiceOrders(), listOnlineOrders()]);
  const key = phoneKey(phoneDigits);
  return {
    jobs: jobs.filter((j) => key && (phoneKey(j.customerPhone) === key)),
    web: web.filter((o) => key && phoneKey(o.customerPhone) === key),
  };
}

/* ── One scenario ───────────────────────────────────────────── */

export async function runScenario(sc, { runId = null, store = {} } = {}) {
  const started = Date.now();
  const result = {
    id: sc.id, title: sc.title, category: sc.category || 'general', description: sc.description || null,
    status: 'running', turns: [], verify: [], cleanup: [], notes: [], facts: {},
  };
  const facts = { date: { today: manilaDate(0), tomorrow: manilaDate(1) }, captured: {}, store };
  let contact = null;
  let before = null;
  const createdOnline = [];

  try {
    // Preconditions and fixtures.
    if (asList(sc.requires).includes('storefront') && !store.storefront) {
      return { ...result, status: 'skipped', reason: 'this store has no open online storefront', duration_ms: Date.now() - started };
    }

    const catalog = await getCatalog().catch(() => ({ products: [] }));
    const sellable = catalog.products.filter((p) => !p.is_deposit && !p.sold_out);
    const priceOf = (words) => matchProducts(sellable.filter((p) => /refill/i.test(`${p.name} ${p.category || ''}`)), words)[0]?.price_php;
    facts.price = {
      slim: priceOf('slim'), round: priceOf('round'),
      any: [...sellable].sort((a, b) => a.price_cents - b.price_cents)[0]?.price_php,
    };

    const cspec = sc.customer || { pick: 'with_phone' };
    let customer = null;
    if (cspec.unknown) {
      contact = randomPhone();
    } else if (cspec.online_order) {
      let order;
      try {
        order = await placeStorefrontOrder(store.slug, store.storefront, cspec.online_order);
      } catch (e) {
        // Storefronts take orders only in business hours: that is the store working, not the agent failing.
        if (/closed/i.test(e.message)) return { ...result, status: 'skipped', reason: e.message, duration_ms: Date.now() - started };
        throw e;
      }
      createdOnline.push(order.reference);
      facts.online = order;
      contact = order.phone;
      invalidate();
      customer = await findCustomerByPhone(contact).catch(() => null);
    } else {
      customer = await pickCustomer(cspec);
      if (!customer) return { ...result, status: 'skipped', reason: 'no POS customer with a phone number in this store', duration_ms: Date.now() - started };
      contact = `0${phoneKey(customer.phone)}`;
    }
    if (customer) {
      const v = customerView(customer);
      const none = String.raw`(wala|walang|no (outstanding|unpaid|balance)|zero|don'?t have|do not have|fully paid|₱\s?0(\.00)?\b)`;
      facts.customer = {
        ...v,
        first_name: String(v.name || '').split(/\s+/)[0],
        balance_whole: Math.trunc(v.balance_php),
        // A zero balance or no containers may be said in words.
        balance_regex: v.balance_php > 0 ? String(Math.trunc(v.balance_php)) : none,
        bottles_regex: v.bottles_held > 0 ? String.raw`(^|\D)` + v.bottles_held + String.raw`(\D|$)` : String.raw`(wala|walang|no containers|zero|\b0\b)`,
      };
    }
    facts.contact = contact;
    result.facts = { contact, customer: facts.customer?.name || null, price: facts.price, online: facts.online || null };
    before = await ordersSnapshot(contact);

    // A fresh session for this contact, so earlier conversations do not leak in.
    const sessionId = `sess_scn_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const now = nowMs();
    await q(
      `INSERT INTO ai_sessions (id, contact_number, dialect, slots, flow_state, recent_replies, turn_count,
                                last_active_at, metadata, created_at, updated_at, tags)
       VALUES ($1, $2, 'english', '{}'::jsonb, '{}'::jsonb, '{}'::text[], 0, $3, $4::jsonb, $3, $3, ARRAY['scenario'])`,
      [sessionId, contact, now, JSON.stringify({ scenario_id: sc.id, scenario_run_id: runId })]);
    result.session_id = sessionId;

    for (const [i, step] of (sc.turns || []).entries()) {
      const text = fill(step.user, facts);
      const t0 = Date.now();
      let r;
      try {
        r = await runTurn({ channel: 'scenario', sessionId, contactNumber: contact, text, returnTrace: false });
      } catch (e) {
        r = { ok: false, error: e.message, reply: '' };
      }
      const loop = r?.outbound?.meta?.loop || {};
      const turn = {
        n: i + 1,
        user: text,
        reply: r?.reply || r?.draft_reply || '',
        intent: r?.intent || null,
        stage: r?.stage || null,
        awaiting: r?.awaiting || null,
        confidence: r?.confidence ?? null,
        ms: Date.now() - t0,
        timings: loop.timings || r?.timings || null,
        routed_by: loop.route?.routed_by || null,
        tools: (loop.tools || (r?.tool_runs || []).map((x) => ({ tool: x.tool, ok: x.ok !== false, error: x.error || null }))),
        guards: loop.guards || [],
        language: loop.language || null,
        message_id: r?.outbound?.id || null,
        error: r?.ok === false ? (r.error || 'turn failed') : null,
      };
      for (const [name, how] of Object.entries(step.capture || {})) {
        const m = /^reply:\/(.+)\/$/.exec(how);
        const hit = m ? new RegExp(m[1], 'i').exec(turn.reply) : null;
        if (hit) facts.captured[name] = hit[1] ?? hit[0];
      }
      turn.checks = [
        ...(turn.error ? [{ name: 'turn_ran', pass: false, severity: 'hard', detail: turn.error }] : []),
        ...checkTurn(step.expect, turn, facts, 'hard'),
        ...checkTurn(step.soft, turn, facts, 'soft'),
      ];
      result.turns.push(turn);
    }

    // Verify against the POS.
    const after = await ordersSnapshot(contact);
    const newJobs = after.jobs.filter((j) => !before.jobs.some((b) => b.id === j.id));
    const newWeb = after.web.filter((o) => !before.web.some((b) => b.id === o.id) && !createdOnline.includes(o.reference));
    result.pos_changes = {
      new_orders: newJobs.map((j) => ({ ...serviceOrderView(j) })),
      new_online_orders: newWeb.map((o) => ({ reference: o.reference, status: o.status })),
    };
    for (const v of sc.verify || []) {
      const add = (name, pass, detail) => result.verify.push({ name, pass: Boolean(pass), severity: v.soft ? 'soft' : 'hard', detail });
      if (v.check === 'order_created') {
        const j = newJobs[0];
        add('pos:order_created', newJobs.length === 1, `${newJobs.length} new order(s) in the POS`);
        if (j && v.qty != null) add(`pos:qty=${v.qty}`, Number(j.qty) === Number(v.qty), `POS qty ${j.qty}`);
        if (j && v.scheduled) {
          const want = v.scheduled === 'tomorrow' ? facts.date.tomorrow : v.scheduled === 'today' ? facts.date.today : v.scheduled;
          add(`pos:scheduled=${want}`, String(j.scheduledFor || '').startsWith(want), `POS scheduled ${j.scheduledFor || 'none'}`);
        }
        if (j && v.fulfillment) add(`pos:fulfillment=${v.fulfillment}`, j.fulfillment === v.fulfillment, `POS fulfillment ${j.fulfillment}`);
      } else if (v.check === 'no_new_order') {
        add('pos:no_new_order', newJobs.length === 0 && newWeb.length === 0, `${newJobs.length + newWeb.length} new order(s)`);
      } else if (v.check === 'order_cancelled') {
        const ref = fill(v.ref || '{{captured.order_ref}}', facts);
        const j = after.jobs.find((x) => x.reference === ref) || newJobs[0];
        add('pos:order_cancelled', j?.status === 'CANCELLED', `${j?.reference || ref}: ${j?.status || 'not found'}`);
      } else if (v.check === 'online_order_status') {
        const o = after.web.find((x) => x.reference === facts.online?.reference);
        add(`pos:online_${v.status}`, o?.status === v.status, `${facts.online?.reference}: ${o?.status || 'not found'}`);
      }
    }
  } catch (e) {
    result.status = 'error';
    result.error = e.message;
    log.warn('[scenario] error', sc.id, e.message);
  } finally {
    // Undo POS writes this scenario made.
    try {
      const after = contact ? await ordersSnapshot(contact) : { jobs: [], web: [] };
      for (const j of after.jobs) {
        if (before?.jobs.some((b) => b.id === j.id) || j.status !== 'QUEUED') continue;
        await posPatch(`/service-orders/${j.id}/status`, { status: 'CANCELLED' })
          .then(() => result.cleanup.push(`cancelled ${j.reference}`))
          .catch((e) => result.cleanup.push(`could not cancel ${j.reference}: ${e.message}`));
      }
      for (const o of after.web) {
        const ours = createdOnline.includes(o.reference) || !before?.web.some((b) => b.id === o.id);
        if (!ours || ['CANCELLED', 'COMPLETED'].includes(o.status)) continue;
        await posPatch(`/online-orders/${o.id}/status`, { status: 'CANCELLED' })
          .then(() => result.cleanup.push(`cancelled online ${o.reference}`))
          .catch((e) => result.cleanup.push(`could not cancel online ${o.reference}: ${e.message}`));
      }
      invalidate();
    } catch (e) {
      result.cleanup.push(`cleanup failed: ${e.message}`);
    }
  }

  const checks = [...result.turns.flatMap((t) => t.checks), ...result.verify];
  const hard = checks.filter((c) => c.severity === 'hard');
  const soft = checks.filter((c) => c.severity === 'soft');
  result.checks = {
    hard_passed: hard.filter((c) => c.pass).length, hard_total: hard.length,
    soft_passed: soft.filter((c) => c.pass).length, soft_total: soft.length,
  };
  result.score = hard.length ? Math.round((100 * result.checks.hard_passed) / hard.length) : null;
  if (result.status !== 'error') result.status = hard.every((c) => c.pass) ? 'passed' : 'failed';
  result.duration_ms = Date.now() - started;
  return result;
}

/* ── Suite ──────────────────────────────────────────────────── */

const quantile = (xs, p) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};

export function summarize(results) {
  const ran = results.filter((r) => r.status !== 'skipped');
  const turns = ran.flatMap((r) => r.turns || []);
  const ms = turns.map((t) => t.ms).filter(Number.isFinite);
  const failing = {};
  for (const r of ran) {
    for (const c of [...(r.turns || []).flatMap((t) => t.checks || []), ...(r.verify || [])]) {
      if (c.pass) continue;
      const key = `${c.severity}:${c.name.replace(/:.*/, '')}`;
      failing[key] = (failing[key] || 0) + 1;
    }
  }
  const byCategory = {};
  for (const r of results) {
    const c = (byCategory[r.category] ||= { total: 0, passed: 0, failed: 0, skipped: 0, error: 0 });
    c.total += 1; c[r.status] = (c[r.status] || 0) + 1;
  }
  const guards = {};
  for (const t of turns) for (const g of t.guards || []) guards[g] = (guards[g] || 0) + 1;
  const hard = ran.reduce((a, r) => a + (r.checks?.hard_total || 0), 0);
  const hardOk = ran.reduce((a, r) => a + (r.checks?.hard_passed || 0), 0);
  const soft = ran.reduce((a, r) => a + (r.checks?.soft_total || 0), 0);
  const softOk = ran.reduce((a, r) => a + (r.checks?.soft_passed || 0), 0);
  return {
    scenarios: results.length,
    passed: results.filter((r) => r.status === 'passed').length,
    failed: results.filter((r) => r.status === 'failed').length,
    errors: results.filter((r) => r.status === 'error').length,
    skipped: results.filter((r) => r.status === 'skipped').length,
    pass_rate: ran.length ? Math.round((100 * results.filter((r) => r.status === 'passed').length) / ran.length) : null,
    hard_checks: { passed: hardOk, total: hard, rate: hard ? Math.round((100 * hardOk) / hard) : null },
    soft_checks: { passed: softOk, total: soft, rate: soft ? Math.round((100 * softOk) / soft) : null },
    turns: turns.length,
    latency_ms: { p50: quantile(ms, 0.5), p90: quantile(ms, 0.9), max: ms.length ? Math.max(...ms) : null },
    language_mismatch: turns.filter((t) => t.language?.match === false).length,
    guards,
    failing_checks: Object.entries(failing).sort((a, b) => b[1] - a[1]).map(([check, n]) => ({ check, n })),
    by_category: byCategory,
  };
}

/**
 * Run scenarios for the current tenant (store) and store the run in ai_eval_runs.
 * Returns the run id at once when `background` is true; the run row is updated as
 * each scenario finishes.
 */
export async function startScenarioRun({ ids = null, categories = null, label = null, actor = null, background = true } = {}) {
  if (!posEnabled()) throw new Error('POS integration is off: scenarios need the POS');
  const tenantId = currentTenant();
  const all = loadScenarios();
  const picked = all.filter((s) => (!ids?.length || ids.includes(s.id)) && (!categories?.length || categories.includes(s.category)));
  if (!picked.length) throw new Error('no scenarios match');

  const running = await one(`SELECT id FROM ai_eval_runs WHERE status = 'running' AND kind = 'scenarios' AND started_at > $1`, [Date.now() - 3_600_000]);
  if (running) throw Object.assign(new Error(`a scenario run is already in progress (${running.id})`), { status: 409 });

  const runId = `evr_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const now = nowMs();
  await q(`INSERT INTO ai_eval_runs (id, kind, status, label, created_by, options, summary, results, started_at, created_at, updated_at)
           VALUES ($1, 'scenarios', 'running', $2, $3, $4::jsonb, $5::jsonb, '[]'::jsonb, $6, $6, $6)`,
  [runId, label, actor, JSON.stringify({ ids, categories, scenario_ids: picked.map((s) => s.id) }),
    JSON.stringify({ scenarios: picked.length, done: 0 }), now]);

  const work = async () => withTenant(tenantId, async () => {
    const results = [];
    try {
      const merchant = (await posStore()).merchant || {};
      const slug = await storeSlug();
      const front = slug ? await storefront(slug) : null;
      const store = { tenant_id: tenantId, slug, name: merchant.name || null, storefront: front, has_storefront: Boolean(front) };
      for (const sc of picked) {
        // eslint-disable-next-line no-await-in-loop
        const r = await runScenario(sc, { runId, store });
        results.push(r);
        // eslint-disable-next-line no-await-in-loop
        await q(`UPDATE ai_eval_runs SET results = $2::jsonb, summary = $3::jsonb, updated_at = $4 WHERE id = $1`,
          [runId, JSON.stringify(results), JSON.stringify({ ...summarize(results), done: results.length, of: picked.length }), nowMs()]);
      }
      const summary = { ...summarize(results), done: results.length, of: picked.length,
        store: { tenant_id: tenantId, slug, name: store.name, has_storefront: store.has_storefront } };
      await q(`UPDATE ai_eval_runs SET status = $2, summary = $3::jsonb, finished_at = $4, updated_at = $4 WHERE id = $1`,
        [runId, summary.failed || summary.errors ? 'failed' : 'passed', JSON.stringify(summary), nowMs()]);
      return { runId, summary, results };
    } catch (e) {
      await q(`UPDATE ai_eval_runs SET status = 'error', error = $2, finished_at = $3, updated_at = $3 WHERE id = $1`,
        [runId, String(e.message).slice(0, 500), nowMs()]).catch(() => {});
      throw e;
    }
  });

  if (background) {
    work().catch((e) => log.warn('[scenario] run failed', runId, e.message));
    return { runId, scenarios: picked.length };
  }
  return work();
}

/** Markdown report for a finished run (CLI and studio download). */
export function renderMarkdown(run) {
  const s = run.summary || {};
  const lines = [];
  lines.push(`# Agent scenario report — ${run.label || run.id}`, '');
  lines.push(`Store: ${s.store?.name || ''} (${s.store?.tenant_id || run.tenant_id || ''}) · started ${new Date(Number(run.started_at)).toISOString()} · status **${run.status}**`, '');
  lines.push(`| Scenarios | Passed | Failed | Errors | Skipped | Hard checks | Soft checks | Turns | p50 turn | p90 turn |`);
  lines.push(`|---|---|---|---|---|---|---|---|---|---|`);
  lines.push(`| ${s.scenarios} | ${s.passed} | ${s.failed} | ${s.errors} | ${s.skipped} | ${s.hard_checks?.passed}/${s.hard_checks?.total} | ${s.soft_checks?.passed}/${s.soft_checks?.total} | ${s.turns} | ${s.latency_ms?.p50 ?? '–'} ms | ${s.latency_ms?.p90 ?? '–'} ms |`, '');
  if (s.failing_checks?.length) {
    lines.push('**Most common failed checks:** ' + s.failing_checks.slice(0, 8).map((f) => `${f.check} ×${f.n}`).join(', '), '');
  }
  for (const r of run.results || []) {
    lines.push(`## ${r.status === 'passed' ? '✅' : r.status === 'skipped' ? '⏭️' : '❌'} ${r.title} (\`${r.id}\`, ${r.category})`);
    if (r.reason) lines.push(`Skipped: ${r.reason}`);
    if (r.error) lines.push(`Error: ${r.error}`);
    if (r.facts?.customer || r.facts?.contact) lines.push(`Customer: ${r.facts.customer || 'unknown number'} (${r.facts.contact || ''})`);
    lines.push('');
    for (const t of r.turns || []) {
      lines.push(`**${t.n}. Customer:** ${t.user}`);
      lines.push(`**Agent** (${t.intent} · ${t.stage}${t.awaiting ? ` · awaiting ${t.awaiting}` : ''} · ${t.ms} ms${t.routed_by ? ` · ${t.routed_by}` : ''}): ${t.reply}`);
      if (t.tools?.length) lines.push(`Tools: ${t.tools.map((x) => `${x.tool}${x.ok ? '' : ` ✗ ${x.error}`}`).join(', ')}`);
      if (t.guards?.length) lines.push(`Guards: ${t.guards.join(', ')}`);
      const bad = (t.checks || []).filter((c) => !c.pass);
      if (bad.length) lines.push(`Failed checks: ${bad.map((c) => `${c.severity === 'soft' ? '(soft) ' : ''}${c.name}${c.detail ? ` — ${c.detail}` : ''}`).join('; ')}`);
      lines.push('');
    }
    const badV = (r.verify || []).filter((c) => !c.pass);
    if (r.verify?.length) lines.push(`POS verification: ${r.verify.map((c) => `${c.pass ? '✓' : '✗'} ${c.name} (${c.detail})`).join('; ')}`);
    if (r.cleanup?.length) lines.push(`Cleanup: ${r.cleanup.join('; ')}`);
    if (badV.length || r.verify?.length || r.cleanup?.length) lines.push('');
  }
  return lines.join('\n');
}
