#!/usr/bin/env node
/**
 * Container entrypoint. Brings an empty database to a working API, then serves.
 *
 *   1. Apply migrations as the owner (ADMIN_DATABASE_URL).
 *   2. Give the RLS role alayon_app its login password (APP_DB_PASSWORD).
 *   3. Create the studio owner (STUDIO_ADMIN_USERNAME / STUDIO_ADMIN_PASSWORD) if missing.
 *   4. Start the API.
 *   5. First boot only: import data/*.json through the API and embed every training row.
 *
 * Every step is idempotent, so restarts are safe.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const env = process.env;
const log = (...a) => console.log('[bootstrap]', ...a);

function run(script, extraEnv = {}, args = []) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'src', 'scripts', script), ...args], { stdio: 'inherit', env: { ...env, ...extraEnv } });
  if (r.status !== 0) throw new Error(`${script} exited with ${r.status}`);
}

async function waitForDb(url, tries = 40) {
  for (let i = 0; i < tries; i++) {
    const c = new pg.Client({ connectionString: url });
    try { await c.connect(); await c.end(); return; } catch { await new Promise((r) => setTimeout(r, 1500)); }
  }
  throw new Error('database did not come up');
}

async function admin(fn) {
  const c = new pg.Client({ connectionString: env.ADMIN_DATABASE_URL });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

await waitForDb(env.ADMIN_DATABASE_URL);
log('applying migrations');
run('migrate.js');

if (env.APP_DB_PASSWORD) {
  await admin((c) => c.query(`ALTER ROLE alayon_app LOGIN PASSWORD '${env.APP_DB_PASSWORD.replace(/'/g, "''")}'`));
  log('alayon_app login ready');
}

const user = env.STUDIO_ADMIN_USERNAME;
if (user && env.STUDIO_ADMIN_PASSWORD) {
  const exists = await admin((c) => c.query(`SELECT 1 FROM users WHERE lower(username) = lower($1) AND deleted_at IS NULL`, [user]));
  if (!exists.rowCount) {
    log(`creating studio owner ${user}`);
    run('user-password.js', { ALAYON_NEW_PASSWORD: env.STUDIO_ADMIN_PASSWORD }, ['--username', user, '--role', 'owner']);
  }
}

await import('../server.js');

// First-boot catalog import, through the API so the same validation and embedding apply.
const counts = await admin(async (c) => {
  await c.query(`SELECT set_config('app.tenant_id', $1, false)`, [env.DEFAULT_TENANT_ID || 'tnt_alayon']);
  const i = await c.query('SELECT count(*)::int AS n FROM ai_intents WHERE deleted_at IS NULL').catch(() => ({ rows: [{ n: 0 }] }));
  const t = await c.query('SELECT count(*)::int AS n FROM ai_training WHERE deleted_at IS NULL').catch(() => ({ rows: [{ n: 0 }] }));
  return { intents: i.rows[0].n, training: t.rows[0].n };
});

if (user && (!counts.intents || !counts.training) && env.SEED_ON_EMPTY !== '0') {
  const base = `http://127.0.0.1:${env.PORT || 3200}/api`;
  const read = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, 'data', f), 'utf8'));
  await new Promise((r) => setTimeout(r, 1500));
  const login = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: user, password: env.STUDIO_ADMIN_PASSWORD }) }).then((r) => r.json());
  if (!login.token) { log('seed skipped: could not log in', login.error); }
  else {
    const call = async (p, body) => {
      const res = await fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${login.token}` }, body: JSON.stringify(body) });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) log(`seed ${p} failed (${res.status})`, out.error || '');
      return out;
    };
    if (!counts.intents) {
      await call('/models/bulk', { items: read('models.json'), on_conflict: 'update' });
      const r = await call('/intents/bulk', { items: read('intents.json'), mode: 'upsert' });
      log('intents imported', r.summary ? JSON.stringify(r.summary) : '');
    }
    if (!counts.training) {
      const r = await call('/training/bulk', { items: read('rag-training.json') });
      log(`training rows imported: ${r.created ?? 0}, skipped ${r.skipped?.length ?? 0}`);
      log('embedding training rows (needs Ollama with the embed model)');
      const e = await call('/training/reindex', {});
      log('reindex', JSON.stringify(e).slice(0, 200));
    }
  }
}
