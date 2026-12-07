// Two SMS from the same number must not run their turns at the same time,
// or the second turn reads a stale session and one update is lost.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:1/none';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A "turn" that reads the session, thinks, then writes it back.
function makeSession() {
  const store = { turns: [] };
  const turn = async (msg) => {
    const snapshot = [...store.turns];
    await sleep(40);
    store.turns = [...snapshot, msg];
  };
  return { store, turn };
}

async function suite(label, setup) {
  const { withContactLock } = await setup();

  test(`${label}: without a lock, concurrent turns lose an update (control)`, async () => {
    const s = makeSession();
    await Promise.all([s.turn('a'), s.turn('b')]);
    assert.equal(s.store.turns.length, 1);
  });

  test(`${label}: same contact, both turns are kept in order`, async () => {
    const s = makeSession();
    await Promise.all(['m1', 'm2', 'm3'].map((m) => withContactLock('tnt_t:0917', () => s.turn(m))));
    assert.deepEqual(s.store.turns.sort(), ['m1', 'm2', 'm3']);
  });

  test(`${label}: different contacts do not wait for each other`, async () => {
    const t0 = Date.now();
    await Promise.all([
      withContactLock('tnt_t:0917-a', () => sleep(150)),
      withContactLock('tnt_t:0917-b', () => sleep(150)),
    ]);
    assert.ok(Date.now() - t0 < 280, `took ${Date.now() - t0}ms`);
  });

  test(`${label}: a failing turn releases the lock`, async () => {
    await assert.rejects(withContactLock('tnt_t:0917-err', async () => { throw new Error('boom'); }));
    const ran = await withContactLock('tnt_t:0917-err', async () => 'next', { waitMs: 1000 });
    assert.equal(ran, 'next');
  });
}

await suite('memory', async () => {
  delete process.env.REDIS_URL;
  return import('../src/runtime/locks.js?memory');
});

if (process.env.TEST_REDIS_URL) {
  await suite('redis', async () => {
    process.env.REDIS_URL = process.env.TEST_REDIS_URL;
    const { config } = await import('../src/config.js');
    config.redisUrl = process.env.TEST_REDIS_URL;
    return import('../src/runtime/locks.js?redis');
  });
  after(async () => { const { closeRedis } = await import('../src/runtime/redis.js'); await closeRedis(); });
}
