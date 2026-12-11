// Phase 3 against the database: edits outside a Turn take the Turn's lock, a staff edit is kept in
// the ledger with its source, and Rewind clears what the undone Turn left for the next one.
// Needs TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const ADMIN = process.env.TEST_ADMIN_DATABASE_URL;
const APP = process.env.TEST_DATABASE_URL;
const skip = !ADMIN || !APP ? 'set TEST_ADMIN_DATABASE_URL and TEST_DATABASE_URL to run' : false;
const T = 'tnt_slot_ledger';

let admin; let db; let edit; let locks; let rewind;

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = APP;
  admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  await admin.query(`INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1,$1,0,0) ON CONFLICT DO NOTHING`, [T]);
  db = await import('../src/db.js');
  edit = await import('../src/session/edit.js');
  locks = await import('../src/runtime/locks.js');
  rewind = await import('../src/langchain/rewind.js');
});

after(async () => {
  if (skip) return;
  for (const t of ['ai_messages', 'ai_sessions']) await admin.query(`DELETE FROM ${t} WHERE tenant_id = $1`, [T]).catch(() => {});
  await admin.query(`DELETE FROM tenants WHERE id = $1`, [T]);
  await admin.end();
  await db.pool.end();
  const { closeRedis } = await import('../src/runtime/redis.js');
  await closeRedis();
  setTimeout(() => process.exit(0), 100).unref();
});

const inT = (fn) => db.withTenant(T, fn);
const session = async (id, fields = {}) => {
  await admin.query(
    `INSERT INTO ai_sessions (id, tenant_id, contact_number, conversation_id, slots, flow_state, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, 0, 0)`,
    [id, T, fields.contact_number ?? null, fields.conversation_id ?? null, JSON.stringify(fields.slots || {}), JSON.stringify(fields.flow_state || {})]);
};
const row = async (id) => (await admin.query(`SELECT slots, flow_state FROM ai_sessions WHERE id = $1`, [id])).rows[0];

test('an edit takes every key a Turn of the session could hold, in one order', async () => {
  const { sessionLockKeys } = await import('../src/runtime/locks.js');
  assert.deepEqual(sessionLockKeys('t', { id: 'ses_b', contact_number: '9171234567', conversation_id: 'conv_a' }),
    ['t:9171234567', 't:conv_a', 't:ses_b']);
  assert.deepEqual(sessionLockKeys('t', { id: 'ses_b', conversation_id: 'ses_b' }), ['t:ses_b']);
});

test('a Turn waits for an edit of its session to finish', { skip }, async () => {
  await session('ses_lock', { contact_number: '9170000001' });
  const order = [];
  let release;
  const held = new Promise((r) => { release = r; });
  let started;
  const inside = new Promise((r) => { started = r; });
  const editing = inT(() => edit.withSessionEdit('ses_lock', async () => { order.push('edit start'); started(); await held; order.push('edit end'); }));
  await inside; // the edit holds the lock now
  // A Turn for the same contact locks on the contact number (turn.js).
  const turn = locks.withContactLock(`${T}:9170000001`, async () => { order.push('turn'); });
  await new Promise((r) => setTimeout(r, 30));
  release();
  await Promise.all([editing, turn]);
  assert.deepEqual(order, ['edit start', 'edit end', 'turn']);
});

test('a staff edit replaces the slots and is kept with its source', { skip }, async () => {
  await session('ses_staff', { slots: { quantity: 2, size: 'round' }, flow_state: { slot_sources: { quantity: { source: 'customer', at: 1 } } } });
  await inT(() => edit.withSessionEdit('ses_staff', () => edit.staffEditSlots('ses_staff', { slots: { quantity: 3, address: 'Purok 2' } })));
  const r = await row('ses_staff');
  assert.deepEqual(r.slots, { quantity: 3, address: 'Purok 2' });
  assert.equal(r.flow_state.slot_sources.quantity.source, 'staff');
  assert.equal(r.flow_state.slot_sources.address.source, 'staff');
  assert.ok(!('size' in r.flow_state.slot_sources));
});

test('Rewind restores the slots and clears what the undone Turn left for the next one', { skip }, async () => {
  await session('ses_rw', {
    slots: { quantity: 5, size: 'slim' },
    flow_state: {
      awaiting_slots: ['schedule'], awaiting_intent: 'order_create',
      last_tool: { tool: 'order_quote', ok: true },
      slot_sources: { quantity: { source: 'customer', at: 150 }, size: { source: 'customer', at: 50 } },
      tool_results: { old: { tool: 'store_information', at: 50, ok: true }, new: { tool: 'order_quote', at: 160, ok: true } },
    },
  });
  await admin.query(`INSERT INTO ai_messages (id, tenant_id, session_id, direction, message, created_at, updated_at)
                     VALUES ('m_rw_in', $1, 'ses_rw', 'in', '5 slim po', 100, 100)`, [T]);
  await admin.query(`INSERT INTO ai_messages (id, tenant_id, session_id, parent_id, direction, message, meta, created_at, updated_at)
                     VALUES ('m_rw_out', $1, 'ses_rw', 'm_rw_in', 'out', 'Kailan po?', $2::jsonb, 200, 200)`,
  [T, JSON.stringify({ analysis: { session: { before: { slots: { size: 'slim' }, turn_count: 1 } } } })]);
  const turn = await inT(() => rewind.rerunnableTurn('m_rw_out'));
  assert.ok(!turn.error, turn.error);
  await inT(() => rewind.rewindTurn(turn));
  const r = await row('ses_rw');
  assert.deepEqual(r.slots, { size: 'slim' });
  assert.deepEqual(r.flow_state.awaiting_slots, []);
  assert.equal(r.flow_state.awaiting_intent, null);
  assert.equal(r.flow_state.last_tool, undefined);
  assert.deepEqual(Object.keys(r.flow_state.tool_results), ['old'], 'results from the undone Turn are gone');
  assert.deepEqual(Object.keys(r.flow_state.slot_sources), ['size']);
});
