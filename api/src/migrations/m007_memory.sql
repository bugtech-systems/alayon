-- m007_memory.sql
-- The agent's memory as typed records, on the tables it already uses.
--
--   Procedures  ai_procedures + ai_procedure_steps: how an intent is carried out,
--               step by step (goal, preconditions, steps with instruction and tool).
--   Knowledge   ai_training memory_type 'knowledge': one verified fact per row.
--   Examples    ai_training memory_type 'example': a real customer message and the
--               reply to it, used for tone, style and templates (never as facts).
--   Phrasings   ai_training memory_type 'phrasing': ways customers say an intent,
--               used by the classifier.
--
-- `kind` stays for the retrieval code and older clients; `memory_type` and the typed
-- `content` are what the Studio and the memory API read and write. Idempotent.

ALTER TABLE ai_training ADD COLUMN IF NOT EXISTS memory_type TEXT;
ALTER TABLE ai_training ADD COLUMN IF NOT EXISTS content JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE ai_training DROP CONSTRAINT IF EXISTS ai_training_memory_type_check;
ALTER TABLE ai_training ADD CONSTRAINT ai_training_memory_type_check
  CHECK (memory_type IS NULL OR memory_type IN ('knowledge', 'example', 'phrasing'));

-- Backfill rows written before this migration (only those with no memory_type yet).
-- Knowledge: kind rag/faq/knowledge. The fact is the stored text.
UPDATE ai_training
   SET memory_type = 'knowledge',
       content = jsonb_strip_nulls(jsonb_build_object(
         'subject', COALESCE(NULLIF(metadata->>'subject', ''), intent, scope),
         'fact', COALESCE(NULLIF(response_text, ''), user_text),
         'scope', scope,
         'intents', CASE WHEN intent IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(intent) END,
         'source', CASE WHEN source IN ('policy', 'manual', 'pos') THEN source ELSE 'manual' END))
 WHERE memory_type IS NULL AND kind IN ('rag', 'faq', 'knowledge');

-- Examples: a customer message with the reply that was given to it.
UPDATE ai_training
   SET memory_type = 'example',
       content = jsonb_strip_nulls(jsonb_build_object(
         'intent', COALESCE(current_intent, intent),
         'stage', COALESCE(NULLIF(metadata->>'stage', ''), 'respond'),
         'language', CASE WHEN dialect IN ('tagalog', 'english', 'taglish') THEN dialect ELSE 'taglish' END,
         'customer', user_text,
         'reply', response_text,
         'template', NULLIF(metadata->>'template', ''),
         'tone', COALESCE(metadata->'tone', '[]'::jsonb),
         'quality', quality))
 WHERE memory_type IS NULL AND kind IN ('example', 'promoted')
   AND response_text IS NOT NULL AND btrim(response_text) <> '';

-- Phrasings: only what a customer said, labelled with the intent it means.
UPDATE ai_training
   SET memory_type = 'phrasing',
       content = jsonb_strip_nulls(jsonb_build_object(
         'intent', COALESCE(current_intent, intent),
         'text', user_text,
         'language', CASE WHEN dialect IN ('tagalog', 'english', 'taglish') THEN dialect ELSE 'taglish' END,
         'prev_intent', NULLIF(prev_intent, 'any')))
 WHERE memory_type IS NULL AND kind IN ('example', 'promoted')
   AND COALESCE(current_intent, intent) IS NOT NULL;

-- Anything left could not be placed: keep it, and flag it for a person to sort out.
UPDATE ai_training
   SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"needs_review": true}'::jsonb
 WHERE memory_type IS NULL AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'needs_review');

CREATE INDEX IF NOT EXISTS idx_ai_training_memory_type
  ON ai_training (tenant_id, memory_type) WHERE deleted_at IS NULL;

-- Procedures: what the procedure is for and what must hold before it starts.
ALTER TABLE ai_procedures ADD COLUMN IF NOT EXISTS goal TEXT;
ALTER TABLE ai_procedures ADD COLUMN IF NOT EXISTS preconditions JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE ai_procedures ADD COLUMN IF NOT EXISTS deleted_at BIGINT;

-- Steps: an instruction the agent follows (description stays as the older field).
ALTER TABLE ai_procedure_steps ADD COLUMN IF NOT EXISTS instruction TEXT;
UPDATE ai_procedure_steps SET instruction = description WHERE instruction IS NULL AND description IS NOT NULL;

-- Both procedure tables already have tenant RLS (m005); restate it so this file
-- can run on its own.
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_procedures', 'ai_procedure_steps'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO alayon_app', t);
  END LOOP;
END $$;
