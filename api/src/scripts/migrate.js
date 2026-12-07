#!/usr/bin/env node
/**
 * Alayon AI — Migration Runner
 *
 * Usage:
 *   node scripts/migrate.js            # apply all pending migrations
 *   node scripts/migrate.js --status   # show applied / pending
 *   node scripts/migrate.js --down 1   # roll back N migrations (if .down.sql exists)
 *
 * Features:
 *   - Ordered by filename (001_, 002_, ...)
 *   - Each migration runs inside a transaction
 *   - Tracks applied migrations in `schema_migrations`
 *   - Advisory lock so two instances can't race
 *   - Fails loudly and stops on the first error
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import 'dotenv/config';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '..', 'migrations');

const DATABASE_URL = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('✗ DATABASE_URL is not set. Add it to your .env file.');
  process.exit(1);
}

const LOCK_KEY = 918273645; // arbitrary but unique to Alayon AI

const args = process.argv.slice(2);
const MODE = args.includes('--status') ? 'status'
           : args.includes('--down')   ? 'down'
           : 'up';
const DOWN_N = MODE === 'down' ? Math.max(1, Number(args[args.indexOf('--down') + 1]) || 1) : 0;

// ---------- helpers ----------
const log = {
  info:  (m) => console.log(`\x1b[36m•\x1b[0m ${m}`),
  ok:    (m) => console.log(`\x1b[32m✓\x1b[0m ${m}`),
  warn:  (m) => console.log(`\x1b[33m!\x1b[0m ${m}`),
  err:   (m) => console.error(`\x1b[31m✗\x1b[0m ${m}`),
  muted: (m) => console.log(`\x1b[90m${m}\x1b[0m`),
};

function listMigrationFiles() {
  if (!fs.existsSync(MIGRATIONS_DIR)) {
    log.err(`Migrations directory not found: ${MIGRATIONS_DIR}`);
    process.exit(1);
  }
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql') && !f.endsWith('.down.sql'))
    .sort((a, b) => a.localeCompare(b));
}

async function ensureMigrationsTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id           TEXT PRIMARY KEY,
      name         TEXT NOT NULL,
      checksum     TEXT NOT NULL,
      applied_at   BIGINT NOT NULL,
      execution_ms INTEGER NOT NULL
    );
  `);
}

async function appliedMigrations(client) {
  const { rows } = await client.query(
    `SELECT id, name, checksum, applied_at FROM schema_migrations ORDER BY id ASC`
  );
  return rows;
}

function sha256(text) {
  // Node ≥ 18 has crypto.subtle in webcrypto, but simplest is createHash
  const { createHash } = require('node:crypto');
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

// ESM-safe variant
import crypto from 'node:crypto';
function checksum(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

// ---------- main ----------
async function main() {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  log.ok('Connected to database');

  try {
    // Cross-process safety
    await client.query(`SELECT pg_advisory_lock($1)`, [LOCK_KEY]);

    await ensureMigrationsTable(client);
    const applied = await appliedMigrations(client);
    const appliedById = new Map(applied.map((m) => [m.id, m]));

    const files = listMigrationFiles();
    if (!files.length) {
      log.warn('No migration files found.');
      return;
    }

    // ----- STATUS -----
    if (MODE === 'status') {
      console.log('\nMigration status:\n');
      for (const file of files) {
        const id = file.replace(/\.sql$/, '');
        const row = appliedById.get(id);
        if (row) log.ok(`${id}  applied  ${new Date(Number(row.applied_at)).toISOString()}`);
        else     log.warn(`${id}  pending`);
      }
      console.log('');
      return;
    }

    // ----- DOWN -----
    if (MODE === 'down') {
      const toRollback = applied.slice(-DOWN_N).reverse();
      if (!toRollback.length) { log.warn('Nothing to roll back.'); return; }

      for (const row of toRollback) {
        const downFile = path.join(MIGRATIONS_DIR, `${row.id}.down.sql`);
        if (!fs.existsSync(downFile)) {
          log.err(`Missing down file: ${row.id}.down.sql — cannot roll back.`);
          process.exit(1);
        }
        const sql = fs.readFileSync(downFile, 'utf8');
        log.info(`Rolling back ${row.id} …`);
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query(`DELETE FROM schema_migrations WHERE id = $1`, [row.id]);
          await client.query('COMMIT');
          log.ok(`Rolled back ${row.id}`);
        } catch (e) {
          await client.query('ROLLBACK');
          log.err(`Rollback failed at ${row.id}: ${e.message}`);
          process.exit(1);
        }
      }
      return;
    }

    // ----- UP -----
    let appliedCount = 0;
    for (const file of files) {
      const id = file.replace(/\.sql$/, '');
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      const sum = checksum(sql);
      const prev = appliedById.get(id);

      if (prev) {
        if (prev.checksum !== sum) {
          log.err(
            `Checksum mismatch for ${id}.\n` +
            `  applied: ${prev.checksum}\n  current: ${sum}\n` +
            `  You edited an already-applied migration. Create a new migration instead.`
          );
          process.exit(1);
        }
        log.muted(`↷ ${id}  already applied`);
        continue;
      }

      log.info(`Applying ${id} …`);
      const t0 = Date.now();
      await client.query('BEGIN');
      try {
        await client.query(sql);
        const ms = Date.now() - t0;
        await client.query(
          `INSERT INTO schema_migrations (id, name, checksum, applied_at, execution_ms)
           VALUES ($1, $2, $3, $4, $5)`,
          [id, file, sum, Date.now(), ms]
        );
        await client.query('COMMIT');
        log.ok(`${id}  applied  (${ms} ms)`);
        appliedCount++;
      } catch (e) {
        await client.query('ROLLBACK');
        log.err(`Failed on ${id}: ${e.message}`);
        if (e.position) log.err(`  SQL position: ${e.position}`);
        if (e.detail)   log.err(`  detail: ${e.detail}`);
        process.exit(1);
      }
    }

    if (appliedCount === 0) log.ok('Everything up to date.');
    else log.ok(`Done. ${appliedCount} migration${appliedCount === 1 ? '' : 's'} applied.`);
  } finally {
    try { await client.query(`SELECT pg_advisory_unlock($1)`, [LOCK_KEY]); } catch {}
    await client.end();
  }
}

main().catch((e) => {
  log.err(e.stack || e.message);
  process.exit(1);
});