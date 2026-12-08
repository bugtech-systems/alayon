// Loop records, POS store mapping per tenant, online orders as jobs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLoopRecord, detectLanguage, languageMatches } from '../src/langchain/loopRecord.js';
import { onlineOrderAsJob, serviceOrderView, OPEN_STATUSES } from '../src/pos/data.js';
import { storeIdForTenant, tenantForStore, setTenantStores, posConfig } from '../src/pos/client.js';
import { tenantIdForSlug } from '../src/pos/tenants.js';
import { config } from '../src/config.js';

test('language detection tells Filipino, Taglish and English apart', () => {
  assert.equal(detectLanguage('Magkano po ang refill ng slim na galon?'), 'tl');
  assert.equal(detectLanguage('Do I still have an unpaid balance with you?'), 'en');
  assert.equal(detectLanguage('Hi po, can I order 3 gallons bukas?'), 'taglish');
  assert.equal(languageMatches('tl', 'en'), false);
  assert.equal(languageMatches('taglish', 'taglish'), true);
  assert.equal(languageMatches('en', 'taglish'), true);
});

test('loop record keeps timings, routing source, tools and every guard', () => {
  const rec = buildLoopRecord({
    trace: {
      stages: {
        classification: { model: 'qwen', parsed: { intent: 'order_create', action: 'proceed', confidence: 0.96, notes: 'promoted_override' } },
        flow: { mode: 'open', allowed: ['a', 'b'], rag_intent_hints: ['order_create'] },
        retrieval: { promoted_count: 2, knowledge_count: 1, example_count: 3 },
        compose: { model: 'qwen', grounding: { checked: true, ok: false, unverified: ['₱45'], unbacked_write_claim: true } },
        confirmation: { required: true, awaiting: true, tool: 'water.order.create' },
      },
    },
    timings: { total: 1200, classify: 400, compose: 500 },
    toolRuns: [{ tool: 'water.order.quote', ok: true, ms: 80 }, { tool: 'water.order.create', ok: false, error: 'DRAWER', write: true }],
    userText: 'Order po ng 3 galon bukas', reply: 'Your order has been placed', stage: 'confirm', awaiting: 'confirmation', intent: 'order_create',
  });
  assert.equal(rec.route.routed_by, 'promoted_override');
  assert.equal(rec.timings.total, 1200);
  assert.deepEqual(rec.guards, ['grounding_blocked', 'unbacked_write_claim']);
  assert.equal(rec.tools[0].ms, 80);
  assert.equal(rec.tools[1].ok, false);
  assert.equal(rec.tools[1].write, true);
  assert.equal(rec.confirmation.awaiting, true);
  assert.equal(rec.language.in, 'tl');
  assert.equal(rec.language.match, false);
  assert.deepEqual(rec.grounding_unverified, ['₱45']);
});

test('the loop only exposes slots the composer asked for on this turn', () => {
  const trace = { stages: {
    classification: { parsed: { missing_slots: ['quantity', 'delivery_date'] } },
    compose: { awaiting_detail: { kind: 'slot', slots: ['quantity'] } },
  } };
  assert.deepEqual(buildLoopRecord({ trace, awaiting: 'slot' }).outcome.requested_slots, ['quantity']);
  assert.deepEqual(buildLoopRecord({ trace, awaiting: 'confirmation' }).outcome.requested_slots, []);
});

test('loop records distinguish strict, open and training requests', () => {
  for (const [overrides, mode] of [
    [{ train_mode: 'off', strict_grounding: true }, 'strict'],
    [{ train_mode: 'off' }, 'open'],
    [{ train_mode: 'free' }, 'training'],
  ]) {
    assert.equal(buildLoopRecord({ trace: { overrides } }).mode, mode);
  }
  assert.equal(buildLoopRecord().mode, null);
});

test('a tenant with no POS store link gets no store (never the default store)', () => {
  setTenantStores([['pos_store-b', 'store-b-id']]);
  assert.equal(storeIdForTenant('pos_store-b'), 'store-b-id');
  assert.equal(storeIdForTenant('pos_unlinked'), null);
  assert.equal(storeIdForTenant(config.defaultTenantId), posConfig.tenantStores[config.defaultTenantId] || posConfig.defaultStoreId || null);
  assert.equal(tenantForStore('store-b-id'), 'pos_store-b');
  setTenantStores([]);
});

test('tenant ids for POS stores follow the tenant id rules', () => {
  assert.equal(tenantIdForSlug('alayon-demo-water'), 'pos_alayon-demo-water');
  assert.match(tenantIdForSlug('Some Store!! Name'), /^[a-z0-9_-]{3,64}$/);
  assert.ok(tenantIdForSlug('x'.repeat(100)).length <= 64);
});

test('an online storefront order reads like an order job, cancellable only while pending', () => {
  const job = onlineOrderAsJob({
    id: 'o1', reference: 'WEB-1234', status: 'PENDING', fulfillment: 'PICKUP', totalCents: 7000,
    items: [{ name: 'Refill slim', qty: 2 }], customerPhone: '0917 555 0411', customerName: 'Juan', createdAt: '2026-12-05T01:00:00Z',
  });
  assert.equal(job.qty, 2);
  assert.ok(OPEN_STATUSES.has(job.status));
  const v = serviceOrderView(job);
  assert.equal(v.source, 'online');
  assert.equal(v.cancellable, true);
  assert.equal(v.amount_due_php, 70);
  assert.equal(serviceOrderView({ ...job, status: 'ACCEPTED' }).cancellable, false);
  assert.equal(serviceOrderView({ id: 's', reference: 'RF-1', status: 'QUEUED' }).cancellable, true);
});
