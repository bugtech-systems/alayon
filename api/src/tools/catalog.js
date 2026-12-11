// src/tools/catalog.js
// A Store's tools as definitions (tools/definition.js): what it can save, reset, export and import.
//   storeDefinitions()          every tool of the Store: the defaults (its own copy when it edited one) and its own tools
//   saveTool(raw, {secret, by}) a new or changed tool; a default tool's name saves the Store's copy of it
//   resetDefault(name)          back to the shipped default (its copy and its settings are removed)
//   exportTools(names)          a bundle of definitions, never a secret
//   importTools(bundle, {dryRun, by})  what would happen to each tool, and with dryRun false, does it
import { one, q, nowMs } from '../db.js';
import { normalizeDefinition, toolBundle, definitionFile, ToolDefinitionError, BUNDLE_FORMAT, TOOL_FORMAT } from './definition.js';
import { DEFAULT_DEFINITIONS, shippedDefinition } from './defaults.js';
import { definitionFromRow, validateDefinition, connectorCatalog } from './custom.js';

export const CUSTOM_NAME = /^custom\.[a-z][a-z0-9_]{1,62}$/;
const sqlCheck = (c) => validateDefinition('sql', c);

/** A definition as the columns of ai_custom_tools. */
function asRow(def) {
  const { inputs, effect, audience, business_types, cache_ttl_s, saves, preview, guidance } = def;
  return {
    kind: def.kind,
    connector: def.kind === 'connector' ? def.config.connector : null,
    description: def.description,
    config: def.kind === 'connector' ? {} : def.config,
    spec: { inputs, effect, audience, business_types, cache_ttl_s, saves, preview, guidance },
  };
}

/** Check a definition for this Store: a default tool's name is its copy of that tool, anything else is custom.* . */
export function checkForStore(raw) {
  const name = String(raw?.name || '');
  const shipped = shippedDefinition(name);
  if (!shipped && !CUSTOM_NAME.test(name)) throw new ToolDefinitionError('A Store tool is named custom.<name> (lowercase letters, digits, underscores).');
  const def = normalizeDefinition(raw, { origin: shipped ? 'default' : 'custom', sqlCheck });
  if (def.kind === 'api' && def.config.transform && !shipped) throw new ToolDefinitionError('Only a default tool runs a transform; describe the call as steps.');
  if (def.kind === 'connector' && !connectorCatalog().some(({ id }) => id === def.config.connector)) {
    throw new ToolDefinitionError(`Connector ${def.config.connector} is not configured for this store.`);
  }
  return { def, base: shipped ? name : null };
}

/** Every tool of the Store as definitions: { def, source: default|default_edited|custom, has_secret }. */
export async function storeDefinitions() {
  const rows = await q(`SELECT name, kind, connector, description, config, spec, base_tool,
                               (secret IS NOT NULL AND secret <> '') AS has_secret FROM ai_custom_tools ORDER BY name`);
  const byName = new Map();
  for (const row of rows) {
    try { byName.set(row.name, { def: definitionFromRow(row), source: row.base_tool ? 'default_edited' : 'custom', has_secret: row.has_secret }); } catch { /* listed by /custom-tools with its problem */ }
  }
  const defaults = DEFAULT_DEFINITIONS.map((d) => byName.get(d.name)?.source === 'default_edited' ? byName.get(d.name) : { def: d, source: 'default', has_secret: false });
  return [...defaults, ...[...byName.values()].filter((t) => t.source === 'custom')];
}

/** Save a tool. A secret of undefined keeps the saved one; null or '' clears it. */
export async function saveTool(raw, { secret = undefined, by = null } = {}) {
  const { def, base } = checkForStore(raw);
  const r = asRow(def);
  const keep = secret === undefined;
  return one(
    `INSERT INTO ai_custom_tools (name, kind, connector, description, config, spec, secret, base_tool, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10)
     ON CONFLICT (tenant_id, name) DO UPDATE SET kind = EXCLUDED.kind, connector = EXCLUDED.connector,
       description = EXCLUDED.description, config = EXCLUDED.config, spec = EXCLUDED.spec, base_tool = EXCLUDED.base_tool,
       updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at,
       secret = CASE WHEN $11 THEN ai_custom_tools.secret ELSE EXCLUDED.secret END
     RETURNING name, kind, connector, description, config, spec, base_tool, (secret IS NOT NULL AND secret <> '') AS has_secret, updated_at`,
    [def.name, r.kind, r.connector, r.description, JSON.stringify(r.config), JSON.stringify(r.spec), keep ? null : (secret || null), base, by, nowMs(), keep],
  );
}

/** Back to the shipped default: the Store's copy and its settings go. */
export async function resetDefault(name) {
  await q('DELETE FROM ai_custom_tools WHERE name = $1 AND base_tool IS NOT NULL', [name]);
  await q('DELETE FROM ai_tool_settings WHERE tool_name = $1', [name]);
  return true;
}

/** A bundle of the named tools (every Store tool when names is empty). */
export async function exportTools(names = []) {
  const all = await storeDefinitions();
  const wanted = names.length ? all.filter((t) => names.includes(t.def.name)) : all;
  return toolBundle(wanted.map((t) => t.def));
}

const same = (a, b) => JSON.stringify(definitionFile(a)) === JSON.stringify(definitionFile(b));

/**
 * Read a tool bundle (or one tool file) into this Store. With dryRun (the default) nothing is
 * written. Each tool's action: create (a new custom tool), replace (a custom tool of that name
 * changes), edit_default (the Store's copy of a default tool), same (nothing to do), skip (a problem).
 * An API tool's secret never travels: an imported tool that needs one gets it set in Studio.
 */
export async function importTools(bundle, { dryRun = true, by = null } = {}) {
  const raws = Array.isArray(bundle?.tools) ? bundle.tools : (bundle?.name ? [bundle] : null);
  if (!raws) return { ok: false, dry_run: dryRun, written: 0, tools: [], error: `Not a tool bundle (${BUNDLE_FORMAT}) or a tool file (${TOOL_FORMAT}).` };
  if (raws.length > 200) return { ok: false, dry_run: dryRun, written: 0, tools: [], error: 'At most 200 tools per file.' };
  const current = new Map((await storeDefinitions()).map((t) => [t.def.name, t]));
  const seen = new Set();
  const plan = raws.map((raw) => {
    const name = raw?.name || null;
    if (seen.has(name)) return { name, action: 'skip', problems: ['the file has this tool twice'] };
    seen.add(name);
    let def; let base;
    try { ({ def, base } = checkForStore(raw)); } catch (e) {
      if (!(e instanceof ToolDefinitionError)) throw e;
      return { name, action: 'skip', problems: [e.message] };
    }
    const now = current.get(def.name);
    const action = now && same(now.def, def) ? 'same' : base ? 'edit_default' : now ? 'replace' : 'create';
    const warnings = def.kind === 'api' && def.config.connection === 'http' && !now?.has_secret ? ['set its secret in Studio if the API needs one'] : [];
    return { name: def.name, action, problems: [], warnings, kind: def.kind, effect: def.effect, raw };
  });
  let written = 0;
  if (!dryRun) {
    for (const p of plan) {
      if (!['create', 'replace', 'edit_default'].includes(p.action)) continue;
      // eslint-disable-next-line no-await-in-loop
      await saveTool(p.raw, { by });
      written += 1;
    }
  }
  return { ok: true, dry_run: dryRun, written, tools: plan.map(({ raw: _r, ...rest }) => rest) };
}
