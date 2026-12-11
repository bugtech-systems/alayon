-- One argument syntax, and the Procedure as an Intent's only tool plan (architecture review, Q6/Q7).
--
-- 1. tool_payload_map values become {{slots.<name>}}. A map written the other way round
--    ({ slot: "arg" }, where the key is a declared slot and the value is not) is turned around.
--    "true"/"false" become booleans and "null" is dropped (as a slot name they never had a value).
--    Values already in the syntax, and literals that are not a plain name, are kept.
-- 2. metadata.tool_sequence / metadata.tool_plan become a Procedure: one tool step per entry, then
--    a respond step. It goes live when the Intent has no live Procedure, else it is kept as a
--    draft for a person to compare. The metadata keys are removed. Step arguments "$x",
--    "${x}" and { "$slot": "x" } become {{slots.x}}; other values are kept as written.

CREATE OR REPLACE FUNCTION pg_temp.slot_ref(v jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN jsonb_typeof(v) = 'object' AND v ? '$slot' THEN to_jsonb('{{slots.' || (v->>'$slot') || '}}')
    WHEN jsonb_typeof(v) = 'string' AND (v #>> '{}') ~* '^\$\{?[a-z][a-z0-9_]*\}?$'
      THEN to_jsonb('{{slots.' || regexp_replace(v #>> '{}', '^\$\{?([A-Za-z][A-Za-z0-9_]*)\}?$', '\1') || '}}')
    ELSE v END
$$;

-- 1. Argument maps.
WITH declared AS (
  SELECT i.id, COALESCE(array_agg(s->>'name') FILTER (WHERE s->>'name' IS NOT NULL), '{}') AS slots
    FROM ai_intents i
    LEFT JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(i.slot_schema) = 'array' THEN i.slot_schema ELSE '[]'::jsonb END) s ON TRUE
   WHERE jsonb_typeof(i.tool_payload_map) = 'object' AND i.tool_payload_map <> '{}'::jsonb
   GROUP BY i.id
), mapped AS (
  SELECT d.id, COALESCE(jsonb_object_agg(
           CASE WHEN jsonb_typeof(e.value) = 'string' AND (e.value #>> '{}') ~* '^[a-z][a-z0-9_]*$'
                     AND lower(e.value #>> '{}') NOT IN ('true', 'false', 'null')
                     AND NOT ((e.value #>> '{}') = ANY(d.slots)) AND e.key = ANY(d.slots)
                THEN e.value #>> '{}' ELSE e.key END,
           CASE WHEN jsonb_typeof(e.value) = 'string' AND lower(e.value #>> '{}') IN ('true', 'false')
                  THEN to_jsonb(lower(e.value #>> '{}') = 'true')
                WHEN jsonb_typeof(e.value) = 'string' AND (e.value #>> '{}') ~* '^[a-z][a-z0-9_]*$'
                     AND NOT ((e.value #>> '{}') = ANY(d.slots)) AND e.key = ANY(d.slots)
                  THEN to_jsonb('{{slots.' || e.key || '}}')
                WHEN jsonb_typeof(e.value) = 'string' AND (e.value #>> '{}') ~* '^[a-z][a-z0-9_]*$'
                  THEN to_jsonb('{{slots.' || (e.value #>> '{}') || '}}')
                WHEN jsonb_typeof(e.value) = 'object' AND (e.value ? 'slot' OR e.value ? 'name') AND NOT e.value ? '$slot'
                  THEN to_jsonb('{{slots.' || COALESCE(e.value->>'slot', e.value->>'name') || '}}')
                ELSE pg_temp.slot_ref(e.value) END)
           FILTER (WHERE NOT (jsonb_typeof(e.value) = 'string' AND lower(e.value #>> '{}') = 'null')), '{}'::jsonb) AS map
    FROM declared d
    JOIN ai_intents i ON i.id = d.id
    CROSS JOIN LATERAL jsonb_each(i.tool_payload_map) e
   GROUP BY d.id
)
UPDATE ai_intents i SET tool_payload_map = m.map
  FROM mapped m WHERE i.id = m.id AND i.tool_payload_map IS DISTINCT FROM m.map;

-- 2. Tool sequences into Procedures.
DO $$
DECLARE
  r record;
  step jsonb;
  steps jsonb;
  proc_id text;
  n int;
  t bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
  live boolean;
  args jsonb;
BEGIN
  FOR r IN
    SELECT id, tenant_id, name, description,
           COALESCE(metadata->'tool_sequence', metadata->'tool_plan') AS seq
      FROM ai_intents
     WHERE deleted_at IS NULL AND (metadata ? 'tool_sequence' OR metadata ? 'tool_plan')
  LOOP
    steps := CASE WHEN jsonb_typeof(r.seq) = 'array' THEN r.seq
                  WHEN jsonb_typeof(r.seq) = 'object' AND jsonb_typeof(r.seq->'steps') = 'array' THEN r.seq->'steps'
                  ELSE '[]'::jsonb END;
    IF jsonb_array_length(steps) > 0 THEN
      live := NOT EXISTS (SELECT 1 FROM ai_procedures p WHERE p.tenant_id = r.tenant_id AND p.intent_name = r.name
                                                          AND p.status = 'active' AND p.deleted_at IS NULL);
      proc_id := 'proc_m021_' || substr(md5(r.id || clock_timestamp()::text), 1, 16);
      INSERT INTO ai_procedures (id, tenant_id, intent_name, version, status, goal, preconditions, backbone, created_by, provenance, created_at, updated_at)
      VALUES (proc_id, r.tenant_id, r.name,
              (SELECT COALESCE(max(version), 0) + 1 FROM ai_procedures WHERE tenant_id = r.tenant_id AND intent_name = r.name),
              CASE WHEN live THEN 'active' ELSE 'draft' END,
              COALESCE(NULLIF(r.description, ''), r.name || ' is done'), '[]'::jsonb, '[]'::jsonb, 'm021',
              jsonb_build_object('source', 'm021_tool_sequence', 'intent_id', r.id), t, t);
      n := 0;
      FOR step IN SELECT value FROM jsonb_array_elements(steps) LOOP
        n := n + 1;
        IF jsonb_typeof(step) = 'string' THEN step := jsonb_build_object('tool', step #>> '{}'); END IF;
        SELECT COALESCE(jsonb_object_agg(e.key, pg_temp.slot_ref(e.value)), '{}'::jsonb) INTO args
          FROM jsonb_each(CASE WHEN jsonb_typeof(step->'args') = 'object' THEN step->'args' ELSE '{}'::jsonb END) e;
        INSERT INTO ai_procedure_steps (id, tenant_id, procedure_id, step_no, action, tool_name, args_map, instruction, description, created_at)
        VALUES (proc_id || '_' || n, r.tenant_id, proc_id, n, 'tool', COALESCE(step->>'tool', step->>'name'), args,
                'Call ' || COALESCE(step->>'tool', step->>'name'), 'Call ' || COALESCE(step->>'tool', step->>'name'), t);
      END LOOP;
      INSERT INTO ai_procedure_steps (id, tenant_id, procedure_id, step_no, action, instruction, description, created_at)
      VALUES (proc_id || '_' || (n + 1), r.tenant_id, proc_id, n + 1, 'respond',
              'Tell the customer what was done and what was found', 'Tell the customer what was done and what was found', t);
    END IF;
    UPDATE ai_intents SET metadata = metadata - 'tool_sequence' - 'tool_plan', updated_at = t WHERE id = r.id;
  END LOOP;
END $$;
