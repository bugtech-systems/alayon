'use strict';
import {q, one, tx} from '../db.js';
import { config } from '../config.js';
import { id, now } from '../utils/ids.js';

const RESPONSE_KEYS = ['intent', 'dialect', 'confidence', 'slots', 'action', 'tool', 'reply'];
const ACTIONS = ['answer', 'ask', 'ask_confirmation', 'execute_tool', 'cancel'];

const asBit = (v, fb = 0) =>
  v === true || v === 1 || v === '1' ? 1 :
  v === false || v === 0 || v === '0' ? 0 : fb;

const asIntents = (v) => {
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string' && x);
  if (typeof v !== 'string') return [];
  const s = v.trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const a = JSON.parse(s);
      return Array.isArray(a) ? a.filter((x) => typeof x === 'string' && x) : [];
    } catch { return []; }
  }
  return s.split(',').map((x) => x.trim()).filter(Boolean);
};

const asMeta = (v) => {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try { const p = JSON.parse(v); return p && typeof p === 'object' ? p : {}; }
    catch { return {}; }
  }
  return {};
};

function normalizeExample(ex, idx = 0) {
  if (!ex || typeof ex !== 'object') throw new Error(`examples[${idx}] must be an object`);
  const customer = String(ex.customer || '').trim();
  if (!customer) throw new Error(`examples[${idx}].customer is required`);

  const r = ex.response;
  if (!r || typeof r !== 'object') throw new Error(`examples[${idx}].response must be an object`);
  for (const k of RESPONSE_KEYS) {
    if (!(k in r)) throw new Error(`examples[${idx}].response missing key: ${k}`);
  }
  if (!ACTIONS.includes(r.action)) {
    throw new Error(`examples[${idx}].response.action invalid: ${r.action}`);
  }
  if (typeof r.reply !== 'string' || !r.reply.trim()) {
    throw new Error(`examples[${idx}].response.reply must be a non-empty string`);
  }
  if (r.reply.length > 480) throw new Error(`examples[${idx}].response.reply exceeds 480 chars`);

  return {
    priority: Number.isFinite(Number(ex.priority)) ? Number(ex.priority) : 5,
    customer,
    response: {
      intent: String(r.intent || 'fallback'),
      dialect: String(r.dialect || 'english'),
      confidence: Number.isFinite(Number(r.confidence)) ? Number(r.confidence) : 0.9,
      slots: r.slots && typeof r.slots === 'object' ? r.slots : {},
      action: r.action,
      tool: r.tool ?? null,
      reply: r.reply.trim(),
    },
  };
}

function asExamples(v) {
  let arr = v;
  if (typeof v === 'string') {
    try { arr = JSON.parse(v); } catch { arr = []; }
  }
  if (!Array.isArray(arr)) return [];
  if (arr.length > 50) throw new Error('examples: max 50 entries per model');
  return arr.map(normalizeExample);
}

function normalize(input) {
  return {
    id: input.id || null,
    name: String(input.name || '').trim(),
    scope: String(input.scope || 'general').trim() || 'general',
    dialect: String(input.dialect || config.persona.defaultDialect).trim()
             || config.persona.defaultDialect,
    intents: asIntents(input.intents),
    system_prompt: String(input.system_prompt || '').trim(),
    examples: asExamples(input.examples ?? []),
    model_name: input.model_name ? String(input.model_name) : null,
    temperature: Number.isFinite(Number(input.temperature)) ? Number(input.temperature) : 0.2,
    is_active: asBit(input.is_active, 1),
    is_default: asBit(input.is_default, 0),
    metadata: asMeta(input.metadata),
  };
}

async function upsertModel(input) {
  const m = normalize(input);
  if (!m.name) throw new Error('ai_models.name is required');
  if (!m.system_prompt) throw new Error('ai_models.system_prompt is required');
  const now = Date.now();

  return tx(async (client) => {
    const q = client.query.bind(client);
    let existing = null;
    if (m.id) existing = (await q(`SELECT id, created_at FROM ai_models WHERE id=$1`, [m.id])).rows[0] || null;
    if (!existing) existing = (await q(
      `SELECT id, created_at FROM ai_models WHERE name=$1 AND deleted_at IS NULL LIMIT 1`,
      [m.name],
    )).rows[0] || null;

    const id = existing?.id || m.id || id('model');
    const createdAt = existing?.created_at ?? now;

    if (m.is_default === 1) {
      await q(
        `UPDATE ai_models SET is_default=0, updated_at=$1
          WHERE id<>$2 AND is_default=1 AND deleted_at IS NULL`,
        [now, id],
      );
    }

    const { rows } = await q(
      `INSERT INTO ai_models
         (id,name,scope,dialect,intents,system_prompt,examples,model_name,
          temperature,is_active,is_default,metadata,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5::text[],$6,$7::jsonb,$8,$9,$10,$11,$12::jsonb,$13,$14)
       ON CONFLICT (id) DO UPDATE SET
         name=EXCLUDED.name, scope=EXCLUDED.scope, dialect=EXCLUDED.dialect,
         intents=EXCLUDED.intents, system_prompt=EXCLUDED.system_prompt,
         examples=EXCLUDED.examples, model_name=EXCLUDED.model_name,
         temperature=EXCLUDED.temperature, is_active=EXCLUDED.is_active,
         is_default=EXCLUDED.is_default, metadata=EXCLUDED.metadata,
         updated_at=EXCLUDED.updated_at
       RETURNING *`,
      [
        id, m.name, m.scope, m.dialect, m.intents, m.system_prompt,
        JSON.stringify(m.examples), m.model_name,
        m.temperature, m.is_active, m.is_default,
        JSON.stringify(m.metadata), createdAt, now,
      ],
    );
    return rows[0];
  });
}

const listModels = () => many(
  `SELECT * FROM ai_models WHERE deleted_at IS NULL
    ORDER BY is_default DESC, name ASC`,
);

const listActiveModels = () => many(
  `SELECT * FROM ai_models WHERE deleted_at IS NULL AND is_active=1
    ORDER BY is_default DESC, name ASC`,
);

export async function getModel(idOrName) {
  if (!idOrName) return null;
  return one(
    `SELECT * FROM ai_models
      WHERE deleted_at IS NULL AND (id=$1 OR name=$1) LIMIT 1`,
    [String(idOrName)],
  );
}

async function getDefault() {
  const row = await one(
    `SELECT * FROM ai_models
      WHERE is_default=1 AND is_active=1 AND deleted_at IS NULL
      ORDER BY updated_at DESC LIMIT 1`,
  );
  if (row) return row;
  return one(
    `SELECT * FROM ai_models
      WHERE is_active=1 AND deleted_at IS NULL
      ORDER BY updated_at DESC LIMIT 1`,
  );
}

async function pickModel({ intent, scope, dialect, preferredId } = {}) {
  if (preferredId) {
    const p = await getModel(preferredId);
    if (p && p.is_active && !p.deleted_at) return p;
  }
  const rows = await listActiveModels();
  if (!rows.length) return null;
  const score = (m) => {
    let s = 0;
    if (m.is_default) s += 10;
    if (scope && m.scope === scope) s += 5;
    if (intent && Array.isArray(m.intents) && m.intents.includes(intent)) s += 4;
    if (dialect && m.dialect === dialect) s += 2;
    return s;
  };
  return [...rows].sort((a, b) => score(b) - score(a))[0];
}

async function setDefaultModel(idOrName) {
  const t = await getModel(idOrName);
  return t ? upsertModel({ ...t, is_default: 1 }) : null;
}

async function toggleActive(idOrName) {
  const t = await getModel(idOrName);
  return t ? upsertModel({ ...t, is_active: t.is_active ? 0 : 1 }) : null;
}

async function deleteModel(idOrName, { hard = false } = {}) {
  const t = await getModel(idOrName);
  if (!t) return false;
  if (hard) await query(`DELETE FROM ai_models WHERE id=$1`, [t.id]);
  else await query(
    `UPDATE ai_models SET deleted_at=$1, updated_at=$1, is_default=0 WHERE id=$2`,
    [Date.now(), t.id],
  );
  return true;
}

// module.exports = {
//   upsertModel, listModels, listActiveModels,
//   getModel, pickModel, setDefaultModel, toggleActive, deleteModel, getDefault,
//   asExamples, normalizeExample, normalize,
// };