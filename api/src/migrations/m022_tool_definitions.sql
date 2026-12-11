-- One tool definition (architecture review, Q4/Q5; api/src/tools/definition.js).
--
-- ai_custom_tools keeps every tool a Store wrote or changed, in the one format:
--   spec       the fields every kind shares: inputs, effect, audience, business_types,
--              cache_ttl_s, saves, preview, guidance. config keeps the kind's own part
--              (an API tool's connection and steps, a SQL tool's query, an MCP tool's url).
--   base_tool  set when the row is the Store's own copy of a default tool: it takes the
--              shipped tool's place for this Store until reset (the row is deleted).
-- kind gains 'mcp' (a tool on an MCP server the owner names).
-- Saved owner tools keep their older config ({ url, method, args, required, result_path });
-- the server reads it into steps when it loads them, and a save writes the new shape.
ALTER TABLE ai_custom_tools ADD COLUMN IF NOT EXISTS spec JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE ai_custom_tools ADD COLUMN IF NOT EXISTS base_tool TEXT;
ALTER TABLE ai_custom_tools ADD COLUMN IF NOT EXISTS updated_by TEXT;

ALTER TABLE ai_custom_tools DROP CONSTRAINT IF EXISTS ai_custom_tools_kind_check;
ALTER TABLE ai_custom_tools ADD CONSTRAINT ai_custom_tools_kind_check
  CHECK (kind IN ('connector', 'api', 'sql', 'mcp') AND (kind <> 'connector' OR connector IS NOT NULL));
ALTER TABLE ai_custom_tools DROP CONSTRAINT IF EXISTS ai_custom_tools_base_tool_check;
ALTER TABLE ai_custom_tools ADD CONSTRAINT ai_custom_tools_base_tool_check
  CHECK (base_tool IS NULL OR base_tool = name);

-- The shared fields of tools saved before: their arguments and whether they write.
UPDATE ai_custom_tools
   SET spec = jsonb_build_object(
         'inputs', jsonb_build_object(
           'type', 'object',
           'properties', COALESCE((SELECT jsonb_object_agg(a.key, jsonb_build_object('type', a.value #>> '{}'))
                                     FROM jsonb_each(CASE WHEN jsonb_typeof(config->'args') = 'object' THEN config->'args' ELSE '{}'::jsonb END) a), '{}'::jsonb),
           'required', CASE WHEN jsonb_typeof(config->'required') = 'array' THEN config->'required'
                            ELSE COALESCE((SELECT jsonb_agg(a.key) FROM jsonb_each(CASE WHEN jsonb_typeof(config->'args') = 'object' THEN config->'args' ELSE '{}'::jsonb END) a), '[]'::jsonb) END),
         'effect', CASE WHEN (config->>'mutating')::boolean IS TRUE
                          OR (config->>'mutating' IS NULL AND kind = 'api' AND upper(COALESCE(config->>'method', 'GET')) <> 'GET')
                        THEN 'write' ELSE 'read' END)
 WHERE spec = '{}'::jsonb AND kind IN ('api', 'sql');
