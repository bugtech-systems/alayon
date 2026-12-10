-- Studio v2 phase 5.
-- Typed procedure steps (§6.1): each step says what it does (ask a slot, call a tool, confirm,
-- branch on a condition, respond) so the agent can follow a procedure step by step.
-- Steps without an action keep working as prompt-only guidance.
ALTER TABLE ai_procedure_steps ADD COLUMN IF NOT EXISTS action TEXT;
ALTER TABLE ai_procedure_steps ADD COLUMN IF NOT EXISTS slot TEXT;
ALTER TABLE ai_procedure_steps ADD COLUMN IF NOT EXISTS when_expr TEXT;
ALTER TABLE ai_procedure_steps ADD COLUMN IF NOT EXISTS goto_step INT;
DO $$ BEGIN
  ALTER TABLE ai_procedure_steps ADD CONSTRAINT ai_procedure_steps_action_check
    CHECK (action IS NULL OR action IN ('ask', 'tool', 'confirm', 'branch', 'respond'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- What a reviewer approved, restated by the model in its own words (§7.5).
ALTER TABLE ai_procedures ADD COLUMN IF NOT EXISTS learned_as TEXT;

-- Turns removed from learning in Review › Sessions (§7.1).
CREATE TABLE IF NOT EXISTS ai_learning_exclusions (
  message_id  TEXT NOT NULL,
  tenant_id   TEXT NOT NULL DEFAULT app_tenant_or_default() REFERENCES tenants(id),
  session_id  TEXT,
  reason      TEXT,
  created_by  TEXT,
  created_at  BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_ai_learning_exclusions_session ON ai_learning_exclusions (tenant_id, session_id);
ALTER TABLE ai_learning_exclusions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ai_learning_exclusions;
CREATE POLICY tenant_isolation ON ai_learning_exclusions
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_learning_exclusions TO alayon_app;
