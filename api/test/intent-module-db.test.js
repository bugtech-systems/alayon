// The Intent module (api/src/intents/intent.js): one Intent saved, loaded, renamed, versioned,
// restored, exported and imported, with its phrasings and Procedure kept together.
// Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL (migration m019 applied).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_intent_module';
const T2 = 'tnt_intent_import';

let admin; let db; let mod;
const inStore = (fn, t = T) => db.withTenant(t, fn);
const opts = { by: 'tester', embed: false };

async function clean(t) {
  for (const table of ['ai_intent_versions', 'ai_procedure_steps', 'ai_procedures', 'ai_training', 'ai_intents']) {
    if (table === 'ai_procedure_steps') {
      await admin.query(`DELETE FROM ai_procedure_steps WHERE procedure_id IN (SELECT id FROM ai_procedures WHERE tenant_id = $1)`, [t]);
    } else {
      await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [t]);
    }
  }
}

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:9';
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  for (const t of [T, T2]) {
    await admin.query(`INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1,$1,0,0) ON CONFLICT DO NOTHING`, [t]);
    await clean(t);
  }
  db = await import('../src/db.js');
  mod = await import('../src/intents/intent.js');
});

after(async () => {
  if (skip) return;
  for (const t of [T, T2]) await clean(t);
  await admin.end();
  await db.pool.end();
});

const procedure = {
  goal: 'The customer knows the price.',
  preconditions: [],
  steps: [
    { action: 'ask', slot: 'product', instruction: 'Ask which product.' },
    { action: 'tool', tool: 'product_informations', instruction: 'Look up the price.', args_map: { query: '{{slots.product}}' } },
    { action: 'respond', instruction: 'Tell the price.' },
  ],
};

test('a saved Intent comes back whole: row, phrasings and Procedure', { skip }, async () => {
  const saved = await inStore(() => mod.saveIntent({
    name: 'price_check', description: 'Asks for a price', phrasings: ['magkano po', 'how much', 'How much'], procedure,
  }, { ...opts, reason: 'create' }));
  assert.equal(saved.status, 'active');
  assert.equal(saved.is_active, true);
  assert.deepEqual(saved.phrasings, ['magkano po', 'how much'], 'trained once, duplicates dropped');
  assert.equal(saved.procedure.status, 'active', 'a live Intent takes its Procedure live');
  assert.equal(saved.procedure.steps.length, 3);
  const rows = await inStore(() => mod.intentRows());
  assert.ok(rows.some((r) => r.name === 'price_check'));
});

test('invalid Intents are refused, and a name is used once', { skip }, async () => {
  await assert.rejects(inStore(() => mod.saveIntent({ name: 'Bad Name' }, opts)), (e) => e.status === 400);
  await assert.rejects(inStore(() => mod.saveIntent({ name: 'seq_intent', metadata: { tool_sequence: [{ tool: 'x' }] } }, opts)),
    (e) => e.status === 400 && /Procedure/.test(e.message));
  await assert.rejects(inStore(() => mod.saveIntent({ name: 'price_check' }, opts)), (e) => e.status === 409);
});

test('a draft stays a draft when the form re-sends its switch', { skip }, async () => {
  const draft = await inStore(() => mod.saveIntent({ name: 'draft_only', status: 'draft', phrasings: ['test lang'] }, opts));
  assert.equal(draft.status, 'draft');
  assert.equal(draft.is_active, false);
  const again = await inStore(() => mod.saveIntent({ id: draft.id, is_active: false, description: 'edited' }, opts));
  assert.equal(again.status, 'draft');
  const rows = await inStore(() => mod.intentRows());
  assert.ok(!rows.some((r) => r.name === 'draft_only'), 'drafts are not live');
  const off = await inStore(() => mod.saveIntent({ id: draft.id, is_active: true }, opts));
  assert.equal(off.status, 'active', 'flipping the switch on makes it live');
});

test('editing phrasings, renaming, then restoring puts all of it back', { skip }, async () => {
  const before = await inStore(() => mod.loadIntent('price_check'));
  const edited = await inStore(() => mod.saveIntent({ id: before.id, name: 'price_ask', phrasings: ['presyo po', 'how much'] }, opts));
  assert.equal(edited.name, 'price_ask');
  assert.equal(edited.version, before.version + 1);
  assert.deepEqual(edited.phrasings.sort(), ['how much', 'presyo po']);
  assert.equal(edited.procedure?.intent, 'price_ask', 'the Procedure follows the rename');

  const list = await inStore(() => mod.versions('price_check'));
  assert.ok(list.length >= 1);
  const out = await inStore(() => mod.restore('price_check', list[0].id, opts));
  assert.equal(out.ok, true);
  const back = await inStore(() => mod.loadIntent(before.id));
  assert.equal(back.name, 'price_check');
  assert.deepEqual(back.phrasings.sort(), ['how much', 'magkano po']);
  assert.equal(back.procedure?.intent, 'price_check');
});

test('older column examples are shown as untrained until the next save trains them', { skip }, async () => {
  await admin.query(
    `INSERT INTO ai_intents (id, tenant_id, name, examples, created_at, updated_at) VALUES ('int_legacy', $1, 'legacy_one', '["hello po"]'::jsonb, 0, 0)`, [T]);
  const legacy = await inStore(() => mod.loadIntent('legacy_one'));
  assert.deepEqual(legacy.phrasings, ['hello po']);
  assert.equal(legacy.untrained_phrasings, 1);
  const saved = await inStore(() => mod.saveIntent({ id: legacy.id, description: 'greeting' }, opts));
  assert.equal(saved.untrained_phrasings, 0);
  assert.deepEqual(saved.phrasings, ['hello po']);
});

test('export then import into another Store: a preview first, then drafts', { skip }, async () => {
  const bundle = await inStore(() => mod.exportBundle(['price_check']));
  assert.equal(bundle.format, mod.BUNDLE_FORMAT);
  assert.equal(bundle.intents.length, 1);
  assert.ok(!('id' in bundle.intents[0]) && !('status' in bundle.intents[0]), 'no Store-specific fields');
  // Each tool travels as its definition (tools/definition.js); a default tool is marked as one.
  assert.deepEqual(bundle.tools.map((t) => [t.name, t.source, t.format, t.kind]), [['product_informations', 'default', 'alayon.tool/1', 'api']]);

  const preview = await inStore(() => mod.importBundle(bundle, { ...opts, toolExists: () => false }), T2);
  assert.equal(preview.dry_run, true);
  assert.equal(preview.intents[0].action, 'create');
  assert.match(preview.intents[0].warnings[0], /product_informations/);
  assert.equal((await inStore(() => mod.intentRows({ statuses: ['draft', 'active'] }), T2)).length, 0, 'a preview writes nothing');

  const done = await inStore(() => mod.importBundle(bundle, { ...opts, dryRun: false }), T2);
  assert.equal(done.created, 1);
  const imported = await inStore(() => mod.loadIntent('price_check'), T2);
  assert.equal(imported.status, 'draft');
  assert.deepEqual(imported.phrasings.sort(), ['how much', 'magkano po']);
  assert.equal(imported.procedure.status, 'draft', 'a draft Intent keeps its Procedure as a draft');

  const again = await inStore(() => mod.importBundle(bundle, opts), T2);
  assert.equal(again.intents[0].action, 'skip');
  await assert.rejects(inStore(() => mod.importBundle({ format: 'other' }, opts), T2), (e) => e.status === 400);
});
