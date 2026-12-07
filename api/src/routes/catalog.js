import { Router } from 'express';
import { q, currentTenant } from '../db.js';
import { config } from '../config.js';

export const catalogRouter = Router();

// ai_settings is one row per tenant; RLS plus this filter pick the caller's row.

/* ────────────────────────────── SCOPES ────────────────────────────── */

/**
 * GET /api/scopes
 * Distinct scopes from intents + training rows + custom_scopes in settings,
 * always includes 'general'.
 */
catalogRouter.get('/scopes', async (_req, res, next) => {
  try {
    const rows = await q(`
      SELECT scope FROM ai_intents WHERE deleted_at IS NULL AND is_active
      UNION
      SELECT scope FROM ai_training WHERE deleted_at IS NULL AND is_active
      UNION
      SELECT 'general'
      ORDER BY 1 ASC
    `);

    const [settingsRow] = await q(
      `SELECT metadata FROM ai_settings WHERE tenant_id = $1 AND deleted_at IS NULL`,
      [currentTenant()],
    );
    const custom = Array.isArray(settingsRow?.metadata?.custom_scopes)
      ? settingsRow.metadata.custom_scopes
      : [];

    const scopes = Array.from(
      new Set([...rows.map((r) => r.scope).filter(Boolean), ...custom]),
    ).sort();

    res.json({ scopes });
  } catch (e) {
    next(e);
  }
});

/**
 * POST /api/scopes
 * Adds a custom scope by persisting it into ai_settings.metadata.custom_scopes.
 */
catalogRouter.post('/scopes', async (req, res, next) => {
  try {
    const { name } = req.body;
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    const scope = name.trim().toLowerCase().replace(/\s+/g, '_');

    // Check if already used by an intent or training row
    const existing = await q(
      `SELECT scope FROM ai_intents WHERE scope = $1 AND deleted_at IS NULL
       UNION
       SELECT scope FROM ai_training WHERE scope = $1 AND deleted_at IS NULL
       LIMIT 1`,
      [scope],
    );
    if (existing.length) {
      return res.json({ scope, existed: true });
    }

    // Check custom_scopes in settings
    const [settingsRow] = await q(
      `SELECT metadata FROM ai_settings WHERE tenant_id = $1 AND deleted_at IS NULL`,
      [currentTenant()],
    );
    const custom = Array.isArray(settingsRow?.metadata?.custom_scopes)
      ? settingsRow.metadata.custom_scopes
      : [];
    if (custom.includes(scope)) {
      return res.json({ scope, existed: true });
    }

    await q(
      `UPDATE ai_settings
         SET metadata = jsonb_set(
               COALESCE(metadata, '{}'::jsonb),
               '{custom_scopes}',
               COALESCE(metadata->'custom_scopes', '[]'::jsonb) || to_jsonb($1::text),
               true
             ),
             updated_at = $2
       WHERE tenant_id = $3`,
      [scope, Date.now(), currentTenant()],
    );

    res.status(201).json({ scope });
  } catch (e) {
    next(e);
  }
});

/**
 * DELETE /api/scopes/:name
 * Removes a custom scope from settings (does not touch intent/training rows).
 */
catalogRouter.delete('/scopes/:name', async (req, res, next) => {
  try {
    const scope = String(req.params.name || '').trim().toLowerCase();
    if (!scope) return res.status(400).json({ error: 'name is required' });
    if (scope === 'general') {
      return res.status(400).json({ error: 'Cannot delete default scope' });
    }

    await q(
      `UPDATE ai_settings
         SET metadata = jsonb_set(
               COALESCE(metadata, '{}'::jsonb),
               '{custom_scopes}',
               COALESCE(
                 (SELECT jsonb_agg(elem)
                    FROM jsonb_array_elements_text(COALESCE(metadata->'custom_scopes', '[]'::jsonb)) elem
                   WHERE elem <> $1),
                 '[]'::jsonb
               ),
               true
             ),
             updated_at = $2
       WHERE tenant_id = $3`,
      [scope, Date.now(), currentTenant()],
    );

    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

/* ────────────────────────────── KINDS ────────────────────────────── */

/**
 * GET /api/kinds
 * Returns kinds from ai_settings.kinds merged with any used in ai_training.
 */
catalogRouter.get('/kinds', async (_req, res, next) => {
  try {
    const [settingsRow] = await q(
      `SELECT kinds FROM ai_settings WHERE tenant_id = $1 AND deleted_at IS NULL`,
      [currentTenant()],
    );

    const configured = (settingsRow?.kinds ?? []).map((k) =>
      typeof k === 'string' ? k : k.value,
    );

    const usedRows = await q(
      `SELECT DISTINCT kind FROM ai_training WHERE deleted_at IS NULL AND is_active`,
    );
    const used = usedRows.map((r) => r.kind).filter(Boolean);

    const kinds = Array.from(new Set([...configured, ...used])).sort();
    res.json({ kinds });
  } catch (e) {
    next(e);
  }
});

/**
 * POST /api/kinds
 * Appends a new kind to ai_settings.kinds.
 */
catalogRouter.post('/kinds', async (req, res, next) => {
  try {
    const { name, label, description } = req.body;
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    const value = name.trim().toLowerCase().replace(/\s+/g, '_');
    const entry = {
      value,
      label: label || name.trim(),
      description: description || '',
    };

    const [row] = await q(
      `SELECT kinds FROM ai_settings WHERE tenant_id = $1 AND deleted_at IS NULL`,
      [currentTenant()],
    );
    const existing = row?.kinds ?? [];
    if (
      existing.some((k) => (typeof k === 'string' ? k : k.value) === value)
    ) {
      return res.json({ kind: value, existed: true });
    }

    await q(
      `UPDATE ai_settings
         SET kinds = COALESCE(kinds, '[]'::jsonb) || to_jsonb($1::jsonb),
             updated_at = $2
       WHERE tenant_id = $3`,
      [JSON.stringify([entry]), Date.now(), currentTenant()],
    );

    res.status(201).json({ kind: value, entry });
  } catch (e) {
    next(e);
  }
});

/**
 * DELETE /api/kinds/:value
 * Removes a kind from ai_settings.kinds (does not touch training rows).
 */
catalogRouter.delete('/kinds/:value', async (req, res, next) => {
  try {
    const value = String(req.params.value || '').trim().toLowerCase();
    if (!value) return res.status(400).json({ error: 'value is required' });

    await q(
      `UPDATE ai_settings
         SET kinds = COALESCE(
               (SELECT jsonb_agg(elem)
                  FROM jsonb_array_elements(COALESCE(kinds, '[]'::jsonb)) elem
                 WHERE (elem->>'value') <> $1),
               '[]'::jsonb
             ),
             updated_at = $2
       WHERE tenant_id = $3`,
      [value, Date.now(), currentTenant()],
    );

    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

/* ────────────────────────────── SLOTS ────────────────────────────── */

/**
 * GET /api/slots
 * Returns the slot catalog from ai_settings.slots.
 */
catalogRouter.get('/slots', async (_req, res, next) => {
  try {
    const [row] = await q(
      `SELECT slots FROM ai_settings WHERE tenant_id = $1 AND deleted_at IS NULL`,
      [currentTenant()],
    );
    res.json({ slots: row?.slots ?? [] });
  } catch (e) {
    next(e);
  }
});

/**
 * POST /api/slots
 * Appends a new slot definition to ai_settings.slots.
 */
catalogRouter.post('/slots', async (req, res, next) => {
  try {
    const {
      name,
      label,
      type = 'string',
      required = false,
      prompt = '',
      options,
    } = req.body;
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'name is required' });
    }
    const slotName = name.trim().toLowerCase().replace(/\s+/g, '_');
    const entry = {
      name: slotName,
      label: label || name.trim(),
      type,
      required,
      prompt,
    };
    if (options) entry.options = options;

    const [row] = await q(
      `SELECT slots FROM ai_settings WHERE tenant_id = $1 AND deleted_at IS NULL`,
      [currentTenant()],
    );
    const existing = row?.slots ?? [];
    if (existing.some((s) => s.name === slotName)) {
      return res.json({ slot: slotName, existed: true });
    }

    await q(
      `UPDATE ai_settings
         SET slots = COALESCE(slots, '[]'::jsonb) || to_jsonb($1::jsonb),
             updated_at = $2
       WHERE tenant_id = $3`,
      [JSON.stringify([entry]), Date.now(), currentTenant()],
    );

    res.status(201).json({ slot: slotName, entry });
  } catch (e) {
    next(e);
  }
});

/**
 * DELETE /api/slots/:name
 * Removes a slot from ai_settings.slots.
 */
catalogRouter.delete('/slots/:name', async (req, res, next) => {
  try {
    const name = String(req.params.name || '').trim().toLowerCase();
    if (!name) return res.status(400).json({ error: 'name is required' });

    await q(
      `UPDATE ai_settings
         SET slots = COALESCE(
               (SELECT jsonb_agg(elem)
                  FROM jsonb_array_elements(COALESCE(slots, '[]'::jsonb)) elem
                 WHERE (elem->>'name') <> $1),
               '[]'::jsonb
             ),
             updated_at = $2
       WHERE tenant_id = $3`,
      [name, Date.now(), currentTenant()],
    );

    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

/* ────────────────────────────── MODELS ────────────────────────────── */

/**
 * GET /api/models
 * Proxies Ollama's tag list. Falls back to settings.default_model_id.
 */
catalogRouter.get('/models', async (_req, res, next) => {
  try {
    const OLLAMA_URL = config.ollamaBaseUrl;
    const r = await fetch(`${OLLAMA_URL}/api/tags`);
    if (!r.ok) throw new Error(`Ollama responded ${r.status}`);
    const data = await r.json();
    res.json({ models: data.models ?? [] });
  } catch (e) {
    // Non-fatal — return settings-based fallback
    try {
      const [row] = await q(
        `SELECT default_model_id FROM ai_settings WHERE tenant_id = $1`,
        [currentTenant()],
      );
      res.json({
        models: row?.default_model_id
          ? [{ name: row.default_model_id }]
          : [],
        warning: 'Ollama unreachable; returned cached default only',
      });
    } catch (inner) {
      next(inner);
    }
  }
});