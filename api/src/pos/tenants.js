// src/pos/tenants.js
// One AI tenant per Alayon POS store.
//
// A tenant's agent works in exactly one POS store (tenants.settings.pos_store_id) and has
// its own intents, training examples, procedures and settings, so each store can be trained
// and tuned on its own. A new store copies its settings from a template tenant (its business
// type's template, else POS_TEMPLATE_TENANT_ID) and starts with one intent, the general
// assistant (intents/starter.js); it trains its own intents from its conversations.
'use strict';

import crypto from 'node:crypto';
import { pool } from '../db.js';
import { config } from '../config.js';
import { log } from '../logger.js';
import { GENERAL_ASSISTANT } from '../intents/starter.js';
import { insertIntents } from '../intents/seedStore.js';
import { posConfig, posStore, setTenantStores, setTenantStore, tenantForStore } from './client.js';

export const TEMPLATE_TENANT_ID = process.env.POS_TEMPLATE_TENANT_ID || config.defaultTenantId;

/* Tenant-scoped tables a new store copies from its template, in insert order: settings only.
   Intents, training and procedures are each store's own (it starts with the general assistant). */
const CLONE_TABLES = [
  { table: 'ai_settings', prefix: 'set' },
  { table: 'sms_settings', prefix: 'sms' },
  { table: 'sms_templates', prefix: 'tpl', where: 'deleted_at IS NULL' },
];
/* A saved business template keeps the whole agent setup of the store it was saved from. */
const TEMPLATE_TABLES = [
  ...CLONE_TABLES,
  { table: 'ai_intents', prefix: 'int', where: 'deleted_at IS NULL' },
  { table: 'ai_training', prefix: 'trn', where: 'deleted_at IS NULL AND is_active' },
  { table: 'ai_procedures', prefix: 'prc', where: "status <> 'retired'" },
  { table: 'ai_procedure_steps', prefix: 'pst', remap: { procedure_id: 'ai_procedures' } },
];

/** Tenant id for a POS store: pos_<slug>, trimmed to the tenant id rules. */
export function tenantIdForSlug(slug) {
  const base = String(slug || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  const id = `pos_${base}`.slice(0, 64).replace(/-+$/, '');
  return id.length >= 3 ? id : `pos_${crypto.randomBytes(4).toString('hex')}`;
}

/** Load every tenant ↔ POS store link into the POS client. Safe to call repeatedly. */
export async function loadTenantStores() {
  const { rows } = await pool.query(
    `SELECT id, settings->>'pos_store_id' AS store_id, settings->>'pos_business_type' AS business_type
       FROM tenants
      WHERE deleted_at IS NULL AND status = 'active' AND settings ? 'pos_store_id'`);
  setTenantStores(rows.map((r) => [r.id, r.store_id, r.business_type]));
  return rows;
}

/** Tenants with their POS store facts, for the studio's store switcher. */
export async function listPosTenants() {
  const { rows } = await pool.query(
    `SELECT id, name, status, settings, created_at
       FROM tenants WHERE deleted_at IS NULL ORDER BY created_at`);
  return rows.map((r) => ({
    tenant_id: r.id,
    name: r.name,
    status: r.status,
    pos_store_id: r.settings?.pos_store_id || (r.id === config.defaultTenantId ? posConfig.defaultStoreId || null : null),
    pos_store_slug: r.settings?.pos_store_slug || null,
    business_type: r.settings?.pos_business_type || null,
    template_tenant: r.settings?.template_tenant || null,
    provisioned_at: r.settings?.provisioned_at || null,
  }));
}

/**
 * Record the default tenant's POS store (POS_STORE_ID) in the database at startup, so the
 * mapping is visible to the studio and a second tenant can never claim the same store.
 */
export async function ensureDefaultTenantMapping() {
  if (!posConfig.defaultStoreId) return;
  const { rows } = await pool.query(`SELECT settings FROM tenants WHERE id = $1`, [config.defaultTenantId]);
  if (!rows[0]) return;
  if (rows[0].settings?.pos_store_id) {
    // Fill in the store's slug and type once, for the studio's store list.
    if (!rows[0].settings.pos_store_slug && rows[0].settings.pos_store_id === posConfig.defaultStoreId) {
      const m = (await posStore(posConfig.defaultStoreId).catch(() => null))?.merchant;
      if (m) await pool.query(`SELECT app_tenant_set_pos($1, $2::jsonb)`,
        [config.defaultTenantId, JSON.stringify({ pos_store_slug: m.slug, pos_business_type: m.businessType })]);
    }
    return;
  }
  const claimed = await pool.query(`SELECT id FROM tenants WHERE settings->>'pos_store_id' = $1`, [posConfig.defaultStoreId]);
  if (claimed.rows.length) return;
  await pool.query(`SELECT app_tenant_set_pos($1, $2::jsonb)`,
    [config.defaultTenantId, JSON.stringify({ pos_store_id: posConfig.defaultStoreId, template_tenant: null })]);
}

async function columnsOf(client, table) {
  const { rows } = await client.query(
    `SELECT column_name, data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`, [table]);
  return rows;
}

const newRowId = (prefix) => `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;

/**
 * Copy the template tenant's agent setup into `toTenant` inside one transaction.
 * Reads run as the template tenant and writes as the new one (RLS applies to both).
 */
async function cloneAgentSetup(client, fromTenant, toTenant, tables = CLONE_TABLES) {
  const idMaps = {};
  const counts = {};
  const now = Date.now();
  for (const spec of tables) {
    const cols = await columnsOf(client, spec.table);
    if (!cols.length) continue;
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [fromTenant]);
    const { rows } = await client.query(
      `SELECT * FROM ${spec.table} WHERE tenant_id = $1${spec.where ? ` AND ${spec.where}` : ''}`, [fromTenant]);
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [toTenant]);
    idMaps[spec.table] = new Map();
    let n = 0;
    for (const row of rows) {
      const newId = newRowId(spec.prefix);
      idMaps[spec.table].set(row.id, newId);
      const out = { ...row, id: newId, tenant_id: toTenant };
      for (const [col, from] of Object.entries(spec.remap || {})) {
        out[col] = idMaps[from]?.get(row[col]) ?? null;
      }
      if ('created_at' in out) out.created_at = now;
      if ('updated_at' in out) out.updated_at = now;
      const names = cols.map((c) => c.column_name).filter((c) => c in out);
      const values = names.map((c) => {
        const type = cols.find((x) => x.column_name === c).data_type;
        const v = out[c];
        if (v !== null && (type === 'jsonb' || type === 'json')) return JSON.stringify(v);
        return v;
      });
      await client.query(
        `INSERT INTO ${spec.table} (${names.join(', ')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')})`,
        values);
      n += 1;
    }
    counts[spec.table] = n;
  }
  return counts;
}

/**
 * Create (or return) the AI tenant for a POS store.
 *   store: { id, slug, name, type }   (from the POS sign-in's store list)
 * Idempotent: a store that already has a tenant returns it with created=false.
 */
export async function provisionTenantForStore(store, { actor = null, template = null } = {}) {
  if (!store?.id || !store?.slug) throw new Error('store id and slug are required');
  const existing = tenantForStore(store.id);
  if (existing) return { tenant_id: existing, created: false };
  // A store takes its settings from its business type's template (tpl_water_refilling,
  // tpl_restaurant…) when one was saved from the Stores screen, else from the default template.
  template = template || (await businessTemplateFor(store.type || store.businessType)) || TEMPLATE_TENANT_ID;

  const tenantId = tenantIdForSlug(store.slug);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const taken = await client.query(`SELECT id, settings->>'pos_store_id' AS store_id FROM tenants WHERE id = $1`, [tenantId]);
    if (taken.rows[0] && taken.rows[0].store_id && taken.rows[0].store_id !== store.id) {
      throw new Error(`tenant ${tenantId} already belongs to another POS store`);
    }
    if (taken.rows[0]?.store_id === store.id) {
      await client.query('COMMIT');
      setTenantStore(tenantId, store.id, store.type || store.businessType);
      return { tenant_id: tenantId, created: false };
    }
    const settings = {
      pos_store_id: store.id,
      pos_store_slug: store.slug,
      pos_business_type: store.type || store.businessType || null,
      template_tenant: template,
      provisioned_at: Date.now(),
      provisioned_by: actor,
    };
    const created = (await client.query(`SELECT app_create_tenant($1, $2, $3::jsonb) AS ok`,
      [tenantId, store.name || store.slug, JSON.stringify(settings)])).rows[0].ok;
    if (!created) await client.query(`SELECT app_tenant_set_pos($1, $2::jsonb)`, [tenantId, JSON.stringify(settings)]);

    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    await client.query(
      `INSERT INTO stores (id, tenant_id, name, created_at, updated_at) VALUES ($1, $2, $3, $4, $4) ON CONFLICT (id) DO NOTHING`,
      [`str_${tenantId}`.slice(0, 80), tenantId, store.name || store.slug, Date.now()]);
    const counts = await cloneAgentSetup(client, template, tenantId);
    counts.ai_intents = await insertIntents(client, [GENERAL_ASSISTANT], { provenance: { source: 'starter', by: actor } });
    await client.query('COMMIT');
    setTenantStore(tenantId, store.id, store.type || store.businessType);
    log.info('[pos] provisioned tenant', tenantId, 'for store', store.slug, counts);
    return { tenant_id: tenantId, created: true, cloned: counts };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/* ── Business-type templates ─────────────────────────────────── */

/** Template tenant id for a POS business type: WATER_REFILLING → tpl_water_refilling. */
export function templateIdFor(businessType) {
  const t = String(businessType || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return t ? `tpl_${t}`.slice(0, 64) : null;
}

/** The saved template for a business type, or null when there is none. */
export async function businessTemplateFor(businessType) {
  const id = templateIdFor(businessType);
  if (!id) return null;
  const { rows } = await pool.query(`SELECT id FROM tenants WHERE id = $1 AND deleted_at IS NULL AND status = 'active'`, [id]);
  return rows[0]?.id || null;
}

/** Saved business templates with what they hold (for the Stores screen). */
export async function listBusinessTemplates() {
  const { rows } = await pool.query(
    `SELECT id, name, settings, updated_at FROM tenants WHERE id LIKE 'tpl!_%' ESCAPE '!' AND deleted_at IS NULL ORDER BY id`);
  return rows.map((r) => ({
    tenant_id: r.id, name: r.name, business_type: r.settings?.business_type || null,
    saved_from: r.settings?.saved_from || null, saved_by: r.settings?.saved_by || null, saved_at: r.settings?.saved_at || null,
  }));
}

/**
 * Save a store's agent setup (settings, intents, approved training, procedures) as the
 * template for its business type: new stores of that type take its settings (not its intents).
 * With replace, an existing template's rows are removed first; without it, it is left alone.
 */
export async function saveBusinessTemplate(fromTenant, businessType, { actor = null, replace = false } = {}) {
  const tplId = templateIdFor(businessType);
  if (!tplId) throw Object.assign(new Error('this store has no business type'), { status: 400 });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const settings = { business_type: businessType, saved_from: fromTenant, saved_by: actor, saved_at: Date.now(), template: true };
    const created = (await client.query(`SELECT app_create_tenant($1, $2, $3::jsonb) AS ok`,
      [tplId, `Template: ${String(businessType).toLowerCase().replace(/_/g, ' ')}`, JSON.stringify(settings)])).rows[0].ok;
    if (!created) {
      if (!replace) { await client.query('ROLLBACK'); return { tenant_id: tplId, created: false, replaced: false, exists: true }; }
      await client.query(`SELECT app_tenant_set_pos($1, $2::jsonb)`, [tplId, JSON.stringify(settings)]);
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tplId]);
      for (const spec of [...TEMPLATE_TABLES].reverse()) {
        // eslint-disable-next-line no-await-in-loop
        await client.query(`DELETE FROM ${spec.table} WHERE tenant_id = $1`, [tplId]);
      }
    }
    const counts = await cloneAgentSetup(client, fromTenant, tplId, TEMPLATE_TABLES);
    await client.query('COMMIT');
    log.info('[pos] saved business template', tplId, 'from', fromTenant, counts);
    return { tenant_id: tplId, created, replaced: !created, counts };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}
