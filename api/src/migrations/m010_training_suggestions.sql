-- Trainer picks waiting for review: an intent chosen for a message, a preferred reply
-- among alternatives, or a corrected reply. Approving one writes training memory.
CREATE TABLE IF NOT EXISTS ai_training_suggestions (
  id              text PRIMARY KEY,
  tenant_id       text NOT NULL DEFAULT app_tenant_or_default() REFERENCES tenants(id),
  kind            text NOT NULL CHECK (kind IN ('intent_example', 'preferred_reply', 'reply_correction')),
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  message_id      text,
  session_id      text,
  utterance       text NOT NULL,
  intent          text,
  from_intent     text,
  prev_intent     text,
  scope           text,
  dialect         text,
  response_text   text,
  original_reply  text,
  rejected_texts  jsonb NOT NULL DEFAULT '[]'::jsonb,
  memory_used     jsonb,
  note            text,
  created_by      text,
  reviewer        text,
  review_note     text,
  result          jsonb,
  created_at      bigint NOT NULL,
  updated_at      bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_training_suggestions_status ON ai_training_suggestions (tenant_id, status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_training_suggestions_pending
  ON ai_training_suggestions (tenant_id, message_id, kind) WHERE status = 'pending' AND message_id IS NOT NULL;
ALTER TABLE ai_training_suggestions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ai_training_suggestions;
CREATE POLICY tenant_isolation ON ai_training_suggestions
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_training_suggestions TO alayon_app;
