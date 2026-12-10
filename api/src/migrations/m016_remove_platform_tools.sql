-- m016: the store-facing tools are only the Alayon Studio default tools (Alayon POS API) and the
-- store's custom tools. knowledge.search and handoff.human are removed: intents that used them keep
-- their reply (staff follow up in the same chat; store facts come from memory) and lose the tool.

UPDATE ai_intents
   SET tool_name = NULL,
       requires_tool = false,
       confirmation_required = false,
       tool_payload_map = '{}'::jsonb
 WHERE tool_name IN ('handoff.human', 'knowledge.search');

UPDATE ai_intents
   SET metadata = jsonb_set(metadata, '{tool_names}',
         COALESCE((SELECT jsonb_agg(n) FROM jsonb_array_elements(metadata->'tool_names') AS n
                    WHERE n #>> '{}' NOT IN ('handoff.human', 'knowledge.search')), '[]'::jsonb))
 WHERE jsonb_typeof(metadata->'tool_names') = 'array'
   AND metadata->'tool_names' ?| ARRAY['handoff.human', 'knowledge.search'];

UPDATE ai_procedure_steps
   SET tool_name = NULL
 WHERE tool_name IN ('handoff.human', 'knowledge.search');
