// Write a store's intents from a starter set (intents/starter.js).
//   insertIntents(client, defs)        inside an open transaction already set to the store's tenant
//                                      (provisioning a new store).
//   replaceStoreIntents(tenant, defs)  remove the store's intents and write the set: old intents are
//                                      soft-deleted (restorable in Intents › Versions), the phrasings
//                                      and examples that taught them are switched off, their
//                                      procedures retired; then the new intents and their phrasings.
import { canonicalArgMap } from '../session/slots.js';

const slotNamesOf = (schema) => (Array.isArray(schema) ? schema : []).map((s) => (typeof s === 'string' ? s : s?.name)).filter(Boolean);
import { withTenant, tx, newId } from '../db.js';
import { createMemory } from '../memory/store.js';
import { invalidateTenant } from '../runtime/cache.js';

const JSON_COLS = new Set(['slot_schema', 'tool_payload_map', 'examples', 'metadata', 'provenance']);
const DEFAULTS = {
  scope: 'general', description: null, priority: 50, model_name: null, system_prompt: null, response_template: null,
  temperature: 0.3, confidence_threshold: 0.55, flow_mode: 'guided', is_terminal: false, next_intents: [],
  fallback_message: null, slot_schema: [], tool_name: null, tool_payload_map: {}, requires_tool: false,
  confirmation_required: false, confirmation_template: null, examples: [], is_active: true, metadata: {},
};
const COLUMNS = Object.keys(DEFAULTS);

const TAGALOG = /\b(po|opo|ng|ba|ako|ko|pa|na|kayo|ninyo|magkano|ilan|kailan|saan|ano|pwede|meron|may|bukas|wala|yung|lang)\b/i;
export const languageOf = (text) => (TAGALOG.test(text) ? 'taglish' : 'english');

/** Insert intent rows with `client` (its transaction already carries the tenant). */
export async function insertIntents(client, defs, { provenance = { source: 'starter' } } = {}) {
  const now = Date.now();
  for (const def of defs) {
    const row = { ...DEFAULTS, ...def, system_prompt: def.system_prompt || def.description || '', examples: def.examples ?? def.phrasings ?? [] };
    row.tool_payload_map = canonicalArgMap(row.tool_payload_map || {}, slotNamesOf(row.slot_schema));
    const vals = COLUMNS.map((c) => (JSON_COLS.has(c) ? JSON.stringify(row[c] ?? DEFAULTS[c]) : row[c] ?? DEFAULTS[c]));
    // eslint-disable-next-line no-await-in-loop
    await client.query(
      `INSERT INTO ai_intents (id, name, ${COLUMNS.join(', ')}, version, status, provenance, created_at, updated_at)
       VALUES ($1, $2, ${COLUMNS.map((_, i) => `$${i + 3}`).join(', ')}, 1, 'active', $${COLUMNS.length + 3}::jsonb, $${COLUMNS.length + 4}, $${COLUMNS.length + 4})`,
      [newId('int'), def.name, ...vals, JSON.stringify({ ...provenance, at: now }), now]);
  }
  return defs.length;
}

/**
 * Replace every intent of `tenantId` with `defs`. Returns counts.
 * Knowledge rows stay (facts about the store); intent-bound phrasings, examples and feedback
 * rows are switched off, not deleted.
 */
export async function replaceStoreIntents(tenantId, defs, { by = null, label = 'starter', embed = true } = {}) {
  return withTenant(tenantId, async () => {
    const now = Date.now();
    const removed = await tx(async (client) => {
      const intents = await client.query(
        `UPDATE ai_intents SET deleted_at = $1, updated_at = $1,
                metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('removed_by_reset', $2::text)
          WHERE deleted_at IS NULL RETURNING name`, [now, label]);
      const training = await client.query(
        `UPDATE ai_training SET is_active = FALSE, updated_at = $1,
                metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('retired_with_intents', $2::text)
          WHERE deleted_at IS NULL AND is_active AND kind IN ('promoted', 'example', 'feedback')
            AND COALESCE(current_intent, intent) IS NOT NULL`, [now, label]);
      const procedures = await client.query(
        `UPDATE ai_procedures SET status = 'retired', updated_at = $1 WHERE status <> 'retired'`, [now]);
      await insertIntents(client, defs, { provenance: { source: label, by } });
      return { intents: intents.rowCount, training: training.rowCount, procedures: procedures.rowCount };
    });
    let phrasings = 0;
    for (const def of defs) {
      for (const text of def.phrasings ?? []) {
        // eslint-disable-next-line no-await-in-loop
        await createMemory('phrasing', { intent: def.name, text, language: languageOf(text), prev_intent: null }, { by, embed });
        phrasings += 1;
      }
    }
    await invalidateTenant(tenantId).catch(() => {});
    return { tenant_id: tenantId, removed, intents: defs.length, phrasings };
  });
}
