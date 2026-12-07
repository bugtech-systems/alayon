#!/usr/bin/env node
/**
 * Nightly job: cluster pending intent proposals for every active tenant so
 * recurring needs reach the review queue as one item.
 *
 *   npm run learning:cluster
 *
 * Schedule it nightly (e.g. Windows Task Scheduler or cron at 02:00 Asia/Manila).
 */
import 'dotenv/config';
import { q, withTenant, pool } from '../db.js';
import { clusterProposals } from '../learning/cluster.js';

try {
  const tenants = await q(`SELECT id FROM tenants WHERE status = 'active' AND deleted_at IS NULL ORDER BY id`);
  for (const t of tenants) {
    const out = await withTenant(t.id, () => clusterProposals());
    console.log(`✓ ${t.id}: ${out.proposals} proposals → ${out.clusters} clusters, ${out.ready} ready (${out.method})`);
  }
} catch (e) {
  console.error('✗', e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
}
