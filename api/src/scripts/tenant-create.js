#!/usr/bin/env node
/**
 * Create a tenant with its first store and its settings rows.
 * Needs a role that may write `tenants` (the DB owner), so it uses
 * ADMIN_DATABASE_URL when set, else DATABASE_URL.
 *
 *   npm run tenant:create -- --id tnt_store2 --name "Store 2"
 */
import 'dotenv/config';
import pg from 'pg';

const args = process.argv.slice(2);
const arg = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
const id = arg('id');
const name = arg('name');
if (!id || !/^[a-z0-9_-]{3,64}$/.test(id) || !name) {
  console.error('usage: npm run tenant:create -- --id <lowercase_id> --name "<name>"');
  process.exit(1);
}

const client = new pg.Client({ connectionString: process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL });
await client.connect();
const t = Date.now();
try {
  await client.query('BEGIN');
  await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [id]);
  await client.query(
    `INSERT INTO tenants (id, name, created_at, updated_at) VALUES ($1, $2, $3, $3) ON CONFLICT (id) DO NOTHING`,
    [id, name, t]);
  await client.query(
    `INSERT INTO stores (id, tenant_id, name, created_at, updated_at) VALUES ($1, $2, $3, $4, $4) ON CONFLICT (id) DO NOTHING`,
    [`str_${id}_main`, id, `${name} main`, t]);
  await client.query(
    `INSERT INTO ai_settings (id, tenant_id, created_at, updated_at) VALUES ($1, $2, $3, $3) ON CONFLICT DO NOTHING`,
    [`set_${id}`, id, t]);
  await client.query(
    `INSERT INTO sms_settings (id, tenant_id, created_at, updated_at) VALUES ($1, $2, $3, $3) ON CONFLICT DO NOTHING`,
    [`sms_${id}`, id, t]);
  await client.query('COMMIT');
  console.log(`✓ tenant ${id} ready. Add a user: npm run user:password -- --username <name> --role owner --tenant ${id}`);
} catch (e) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('✗', e.message);
  process.exitCode = 1;
} finally {
  await client.end();
}
