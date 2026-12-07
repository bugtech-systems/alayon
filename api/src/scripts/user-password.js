#!/usr/bin/env node
/**
 * Create a studio user or reset a password, and make them a member of a tenant.
 *
 *   npm run user:password -- --username admin --role owner [--tenant tnt_alayon]
 *   (prompts for the password; or set ALAYON_NEW_PASSWORD)
 */
import 'dotenv/config';
import readline from 'node:readline';
import { q, one, nowMs, newId, pool, withTenant } from '../db.js';
import { config } from '../config.js';
import { hashPassword } from '../auth/password.js';

const args = process.argv.slice(2);
const arg = (k) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : undefined; };
const username = arg('username');
const role = arg('role');
const tenant = arg('tenant') || config.defaultTenantId;
const ROLES = ['owner', 'manager', 'trainer', 'cashier', 'rider'];

if (!username) { console.error('usage: npm run user:password -- --username <name> [--role owner|manager|trainer|cashier|rider]'); process.exit(1); }
if (role && !ROLES.includes(role)) { console.error(`role must be one of ${ROLES.join(', ')}`); process.exit(1); }

async function ask(prompt) {
  if (process.env.ALAYON_NEW_PASSWORD) return process.env.ALAYON_NEW_PASSWORD;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((r) => rl.question(prompt, (a) => { rl.close(); r(a); }));
}

try {
  const password = await ask(`New password for ${username}: `);
  await withTenant(tenant, () => upsert(password));
} catch (e) {
  console.error('✗', e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}

async function upsert(password) {
  const hash = await hashPassword(password);
  const existing = await one(`SELECT id FROM users WHERE lower(username) = lower($1) AND deleted_at IS NULL`, [username]);
  const t = nowMs();
  if (existing) {
    await q(`UPDATE users SET password_hash = $1, password = NULL, role = COALESCE($2, role), updated_at = $3 WHERE id = $4`,
      [hash, role || null, t, existing.id]);
    console.log(`✓ updated ${username}`);
  } else {
    await q(`INSERT INTO users (id, username, role, password_hash, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$5)`,
      [newId('usr'), username, role || 'manager', hash, t]);
    console.log(`✓ created ${username}`);
  }
  const u = await one(`SELECT id, role FROM users WHERE lower(username) = lower($1) AND deleted_at IS NULL`, [username]);
  const tenantRole = role || (ROLES.includes(u.role) ? u.role : 'manager');
  await q(
    `INSERT INTO tenant_users (id, tenant_id, user_id, role, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $5)
     ON CONFLICT (tenant_id, user_id) WHERE deleted_at IS NULL
     DO UPDATE SET role = EXCLUDED.role, updated_at = EXCLUDED.updated_at`,
    [newId('tu'), tenant, u.id, tenantRole, nowMs()],
  );
  console.log(`✓ ${username} is ${tenantRole} in ${tenant}`);
}
