// One Proposal path (Phase 6): approving checks first and goes live only if the check passes.
// While the check runs, customers see nothing of the change; passing makes the Intent, its
// phrasings and its Procedure live together; failing leaves a live Intent exactly as it was.
// A person's pick is a Proposal too, in the same table.
// Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_proposal_path';
const TABLES = ['ai_intent_proposals', 'ai_intent_versions', 'ai_procedure_steps', 'ai_procedures', 'ai_intents', 'ai_training',
  'ai_messages', 'ai_sessions', 'ai_settings'];

let admin; let db; let activate; let proposals; let intent; let suggestions; let support;

/** Writes a real training row, as upsertTraining does, without embedding it. */
const trainer = async (row) => {
  const id = `trn_pp_${Math.random().toString(36).slice(2, 10)}`;
  await db.q(
    `INSERT INTO ai_training (id, intent, current_intent, scope, kind, user_text, source, quality, is_active, metadata, created_at, updated_at)
     VALUES ($1,$2,$2,$3,$4,$5,$6,1,TRUE,$7::jsonb,$8,$8)`,
    [id, row.intent, row.scope || 'general', row.kind || 'example', row.userText, row.source || 'proposal', JSON.stringify(row.metadata || {}), Date.now()]);
  return id;
};

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:9';
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1,$1,0,0) ON CONFLICT DO NOTHING`, [T]);
  await admin.query(`INSERT INTO ai_settings (id, tenant_id, created_at, updated_at) VALUES ($1,$2,0,0) ON CONFLICT DO NOTHING`, [`set_${T}`, T]);
  db = await import('../src/db.js');
  activate = await import('../src/learning/activate.js');
  proposals = await import('../src/learning/proposals.js');
  intent = await import('../src/intents/intent.js');
  suggestions = await import('../src/learning/suggestions.js');
  support = await import('../src/langchain/pipeline/support.js');
});

after(async () => {
  if (skip) return;
  activate?.setEvaluator(async ({ cases }) => cases.map((c) => ({ ...c, ok: true })));
  for (const t of TABLES) await admin.query(`DELETE FROM ${t} WHERE tenant_id = $1`, [T]).catch(() => {});
  await admin.query(`DELETE FROM tenants WHERE id = $1`, [T]);
  await admin.end();
  await db.pool.end();
  const { closeRedis } = await import('../src/runtime/redis.js');
  await closeRedis();
  setTimeout(() => process.exit(0), 100).unref();
});

const inT = (fn) => db.withTenant(T, fn);
const row = async (name) => (await admin.query(`SELECT * FROM ai_intents WHERE tenant_id = $1 AND name = $2`, [T, name])).rows[0];
const PROCEDURE = { goal: 'The delivery slot is booked', preconditions: [], steps: [{ action: 'respond', instruction: 'Offer the open delivery slots' }] };

test('during the check a new Intent is a draft customers never load, and its phrasings stay hidden', { skip }, async () => {
  let seen = null;
  activate.setEvaluator(async ({ cases, candidate }) => {
    // What a customer Turn would load right now, and what the check itself is given.
    seen = {
      status: (await row('slot_booking'))?.status,
      customerNames: (await support.loadIntents({ statuses: ['active'] })).map((i) => i.name),
      phrasings: (await intent.loadIntent('slot_booking')).phrasings,
      hidden: (await db.q(`SELECT count(*)::int AS n FROM ai_training WHERE metadata->>'awaiting_check' = 'slot_booking' AND is_active`))[0].n,
      candidate: candidate?.name,
      candidateDescription: candidate?.row?.description,
    };
    return cases.map((c) => ({ ...c, ok: true }));
  });
  const id = await inT(() => proposals.recordProposal({ utterance: 'pwede po ba magpa-book ng delivery slot', contactNumber: '09170000001' }));
  const out = await inT(() => activate.approveProposal(id,
    { name: 'slot_booking', description: 'Books a delivery slot', examples: ['pwede po ba magpa-book ng delivery slot', 'book a slot for tomorrow'] },
    { reviewer: 'owner', wait: true, trainer, procedure: PROCEDURE }));
  assert.equal(out.state, 'approved', JSON.stringify(out));
  assert.equal(seen.status, 'draft');
  assert.ok(!seen.customerNames.includes('slot_booking'), 'customers never load the draft');
  assert.deepEqual(seen.phrasings, [], 'phrasings awaiting the check are not the Intent\'s yet');
  assert.equal(seen.hidden, 2);
  assert.equal(seen.candidate, 'slot_booking');
  assert.equal(seen.candidateDescription, 'Books a delivery slot');
});

test('passing makes the Intent, its phrasings and its Procedure live together', { skip }, async () => {
  const live = await row('slot_booking');
  assert.equal(live.status, 'active');
  assert.equal(live.is_active, true);
  const loaded = await inT(() => intent.loadIntent('slot_booking'));
  assert.deepEqual([...loaded.phrasings].sort(), ['book a slot for tomorrow', 'pwede po ba magpa-book ng delivery slot']);
  assert.equal(loaded.procedure?.status, 'active');
  const waiting = await admin.query(`SELECT count(*)::int AS n FROM ai_training WHERE tenant_id = $1 AND metadata ? 'awaiting_check'`, [T]);
  assert.equal(waiting.rows[0].n, 0);
  assert.ok((await inT(() => support.loadIntents({ statuses: ['active'] }))).some((i) => i.name === 'slot_booking'));
});

test('a failed check leaves a live Intent exactly as it was and switches its new rows off', { skip }, async () => {
  const before = await row('slot_booking');
  activate.setEvaluator(async ({ cases }) => cases.map((c) => ({ ...c, got: 'other', ok: false })));
  const id = await inT(() => proposals.recordProposal({ utterance: 'may slot pa po ba sa sabado', contactNumber: '09170000002' }));
  const out = await inT(() => activate.approveProposal(id,
    { name: 'slot_booking', description: 'A worse description', examples: ['may slot pa po ba sa sabado', 'slot sa weekend'] },
    { reviewer: 'owner', wait: true, trainer }));
  assert.equal(out.state, 'eval_failed');
  const after = await row('slot_booking');
  assert.equal(after.description, before.description);
  assert.equal(after.version, before.version);
  assert.equal(after.status, 'active');
  const rows = await admin.query(`SELECT is_active FROM ai_training WHERE tenant_id = $1 AND user_text IN ('may slot pa po ba sa sabado', 'slot sa weekend')`, [T]);
  assert.ok(rows.rows.length === 2 && rows.rows.every((r) => !r.is_active));
  const p = (await admin.query(`SELECT status, eval FROM ai_intent_proposals WHERE id = $1`, [id])).rows[0];
  assert.equal(p.status, 'eval_failed');
  assert.equal(p.eval.passed, false);
});

test('a person\'s pick is a Proposal with origin person, and never mixes into the agent\'s list', { skip }, async () => {
  await admin.query(`INSERT INTO ai_sessions (id, tenant_id, contact_number, created_at, updated_at) VALUES ('ses_pp', $1, '09170000003', 0, 0) ON CONFLICT DO NOTHING`, [T]);
  await admin.query(`INSERT INTO ai_messages (id, tenant_id, session_id, direction, message, created_at, updated_at) VALUES
                     ('m_pp_in', $1, 'ses_pp', 'in', 'kailan po ang delivery', 1, 1)`, [T]);
  await admin.query(`INSERT INTO ai_messages (id, tenant_id, session_id, parent_id, direction, message, intent, created_at, updated_at) VALUES
                     ('m_pp_out', $1, 'ses_pp', 'm_pp_in', 'out', 'Bukas po.', 'fallback', 2, 2)`, [T]);
  const s = await inT(() => suggestions.suggest({ kind: 'intent_example', messageId: 'm_pp_out', intent: 'slot_booking', by: 'trainer' }));
  assert.equal(s.kind, 'intent_example');
  assert.equal(s.intent, 'slot_booking');
  const stored = (await admin.query(`SELECT origin, kind, pick, source FROM ai_intent_proposals WHERE id = $1`, [s.id])).rows[0];
  assert.deepEqual(stored, { origin: 'person', kind: 'phrasing', pick: 'intent_example', source: 'suggestion' });
  const agentList = await inT(() => proposals.listProposals({ status: 'open' }));
  assert.ok(!agentList.some((p) => p.id === s.id));
  assert.ok((await inT(() => suggestions.listSuggestions({ status: 'pending' }))).some((p) => p.id === s.id));
  // A second pick for the same reply replaces the first.
  const again = await inT(() => suggestions.suggest({ kind: 'intent_example', messageId: 'm_pp_out', intent: 'order_status', by: 'trainer' }));
  assert.equal(again.id, s.id);
  assert.equal(again.intent, 'order_status');
  // Approval of Intents takes agent Proposals only; a pick is approved through its own path.
  assert.equal((await inT(() => activate.approveProposal(s.id, { name: 'slot_booking' }, { reviewer: 'owner', wait: true }))).status, 404);
});
