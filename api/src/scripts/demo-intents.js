#!/usr/bin/env node
/**
 * Give each demo store intents that fit its business (intents/starter.js): its current intents
 * are removed (soft-deleted, restorable in Intents › Versions), the phrasings and examples that
 * taught them switched off and their procedures retired, then the business set is written.
 *
 *   npm run intents:demo                       every store whose POS slug starts with alayon-demo
 *   npm run intents:demo -- --tenant pos_x     one store (repeat --tenant for more)
 *   npm run intents:demo -- --dry-run          show what would change
 */
import 'dotenv/config';
import { pool } from '../db.js';
import { businessIntents } from '../intents/starter.js';
import { replaceStoreIntents } from '../intents/seedStore.js';

const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const picked = args.flatMap((a, i) => (a === '--tenant' && args[i + 1] ? [args[i + 1]] : []));

const { rows } = await pool.query(
  `SELECT id, name, settings->>'pos_business_type' AS type FROM tenants
    WHERE deleted_at IS NULL AND ${picked.length ? 'id = ANY($1)' : `settings->>'pos_store_slug' LIKE 'alayon-demo%'`}
    ORDER BY id`, picked.length ? [picked] : []);
if (!rows.length) {
  console.error(picked.length ? `no such store: ${picked.join(', ')}` : 'no demo stores (POS slug alayon-demo…) found');
  process.exit(1);
}

let failed = 0;
for (const t of rows) {
  const set = businessIntents(t.type);
  if (!set) { console.log(`- ${t.id} (${t.name}): no starter set for business type ${t.type ?? 'none'}, skipped`); continue; }
  if (dry) { console.log(`~ ${t.id} (${t.name}, ${t.type}): would write ${set.map((i) => i.name).join(', ')}`); continue; }
  try {
    // eslint-disable-next-line no-await-in-loop
    const out = await replaceStoreIntents(t.id, set, { by: 'script:demo-intents', label: 'demo_reset' });
    console.log(`✓ ${t.id} (${t.name}, ${t.type}): removed ${out.removed.intents} intents, ${out.removed.training} phrasings/examples, `
      + `${out.removed.procedures} procedures; wrote ${out.intents} intents and ${out.phrasings} phrasings`);
  } catch (e) {
    failed += 1;
    console.error(`✗ ${t.id}: ${e.message}`);
  }
}
await pool.end();
const { closeRedis } = await import('../runtime/redis.js');
await closeRedis().catch(() => {});
process.exit(failed ? 1 : 0);
