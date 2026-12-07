#!/usr/bin/env node
/**
 * Play the real-world scenarios (data/scenarios/*.json) through the live agent against a
 * store's POS data, and write a report.
 *
 *   npm run scenarios                                   # default tenant, every scenario
 *   npm run scenarios -- --tenant pos_water-mobile-qa-20261205050223
 *   npm run scenarios -- --ids pos_order_delivery_tomorrow,online_order_status
 *   npm run scenarios -- --category pos_order --label "after prompt change"
 *
 * Needs the POS API, Ollama and the AI database. Orders a scenario places are cancelled
 * in the POS afterwards. Reports go to reports/scenarios/<run id>.{json,md} and the run is
 * also stored in ai_eval_runs (studio: Reports → Scenarios).
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { withTenant, pool } from '../db.js';
import { config } from '../config.js';
import { loadTenantStores, ensureDefaultTenantMapping } from '../pos/tenants.js';
import { startScenarioRun, renderMarkdown } from '../evals/scenarios.js';

const args = process.argv.slice(2);
const arg = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const list = (v) => (v ? String(v).split(',').map((x) => x.trim()).filter(Boolean) : null);
const tenant = arg('tenant', config.defaultTenantId);

await ensureDefaultTenantMapping().catch(() => {});
await loadTenantStores();

const out = await withTenant(tenant, () => startScenarioRun({
  ids: list(arg('ids')), categories: list(arg('category')), label: arg('label', 'cli'), actor: 'cli', background: false,
}));

const run = { id: out.runId, tenant_id: tenant, label: arg('label', 'cli'), status: out.summary.failed || out.summary.errors ? 'failed' : 'passed',
  started_at: Date.now(), summary: out.summary, results: out.results };
const dir = path.resolve('reports/scenarios');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, `${out.runId}.json`), JSON.stringify(run, null, 2));
fs.writeFileSync(path.join(dir, `${out.runId}.md`), renderMarkdown(run));

const s = out.summary;
console.log(`\n${tenant}: ${s.passed}/${s.scenarios - s.skipped} scenarios passed (${s.skipped} skipped), hard checks ${s.hard_checks.passed}/${s.hard_checks.total}, soft ${s.soft_checks.passed}/${s.soft_checks.total}, p50 turn ${s.latency_ms.p50} ms`);
for (const r of out.results) {
  const bad = [...(r.turns || []).flatMap((t) => (t.checks || []).filter((c) => !c.pass && c.severity === 'hard').map((c) => `t${t.n} ${c.name}`)),
    ...(r.verify || []).filter((c) => !c.pass).map((c) => c.name)];
  console.log(`  ${r.status.padEnd(7)} ${r.id}${r.reason ? ` — ${r.reason}` : ''}${r.error ? ` — ${r.error}` : ''}${bad.length ? ` — ${bad.join(', ')}` : ''}`);
}
console.log(`Report: reports/scenarios/${out.runId}.md`);
await pool.end();
process.exit(0);
