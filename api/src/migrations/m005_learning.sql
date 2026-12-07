-- m005_learning.sql — Train Mode, intent proposals and versions, procedures,
-- message feedback, and reply drafts held for review in Guided mode.

-- Train Mode replaces the old training_mode boolean (which only picked an engine).
ALTER TABLE ai_settings ADD COLUMN IF NOT EXISTS train_mode TEXT NOT NULL DEFAULT 'off';
ALTER TABLE ai_settings DROP CONSTRAINT IF EXISTS ai_settings_train_mode_check;
ALTER TABLE ai_settings ADD CONSTRAINT ai_settings_train_mode_check CHECK (train_mode IN ('off','guided','free'));
ALTER TABLE ai_sessions ADD COLUMN IF NOT EXISTS train_mode TEXT;   -- per-session override, NULL = tenant setting
ALTER TABLE ai_sessions DROP CONSTRAINT IF EXISTS ai_sessions_train_mode_check;
ALTER TABLE ai_sessions ADD CONSTRAINT ai_sessions_train_mode_check CHECK (train_mode IS NULL OR train_mode IN ('off','guided','free'));

-- Intent versions: every activation snapshots the previous row so it can be rolled back.
ALTER TABLE ai_intents ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1;
ALTER TABLE ai_intents ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE ai_intents ADD COLUMN IF NOT EXISTS provenance JSONB;
ALTER TABLE ai_intents DROP CONSTRAINT IF EXISTS ai_intents_status_check;
ALTER TABLE ai_intents ADD CONSTRAINT ai_intents_status_check CHECK (status IN ('draft','active','retired'));

CREATE TABLE IF NOT EXISTS ai_intent_versions (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL DEFAULT app_tenant_or_default(),
  intent_id   TEXT NOT NULL,
  intent_name TEXT NOT NULL,
  version     INT NOT NULL,
  snapshot    JSONB NOT NULL,        -- full ai_intents row before the change (NULL-equivalent {} if new)
  reason      TEXT,                  -- 'approve_proposal' | 'rollback' | ...
  created_by  TEXT,
  created_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_intent_versions_name ON ai_intent_versions (tenant_id, intent_name, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_intent_proposals (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL DEFAULT app_tenant_or_default(),
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','ready','evaluating','approved','eval_failed','rejected','merged')),
  source          TEXT NOT NULL DEFAULT 'low_confidence',   -- low_confidence | free_mode | operator
  utterance       TEXT NOT NULL,
  session_id      TEXT,
  message_id      TEXT,
  contact_hash    TEXT,                -- hashed, for "distinct customers" counts without PII
  confidence      NUMERIC,
  top_candidates  JSONB,               -- [{intent, score}]
  suggested_name  TEXT,
  suggested       JSONB,               -- free-mode draft: description, examples, slots, tools, next_intents
  cluster_id      TEXT,
  cluster_size    INT NOT NULL DEFAULT 1,
  distinct_sessions INT NOT NULL DEFAULT 1,
  intent_id       TEXT,
  intent_name     TEXT,
  eval            JSONB,
  reviewer        TEXT,
  review_note     TEXT,
  provenance      JSONB,
  created_at      BIGINT NOT NULL,
  updated_at      BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_intent_proposals_status ON ai_intent_proposals (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_intent_proposals_cluster ON ai_intent_proposals (tenant_id, cluster_id);

CREATE TABLE IF NOT EXISTS ai_procedures (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL DEFAULT app_tenant_or_default(),
  intent_name TEXT NOT NULL,
  version     INT NOT NULL DEFAULT 1,
  status      TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','retired')),
  backbone    JSONB NOT NULL DEFAULT '[]'::jsonb,   -- [{milestone, description}]
  created_by  TEXT,
  provenance  JSONB,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_ai_procedures_active
  ON ai_procedures (tenant_id, intent_name) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS ai_procedure_steps (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL DEFAULT app_tenant_or_default(),
  procedure_id    TEXT NOT NULL,
  step_no         INT NOT NULL,
  description     TEXT,
  tool_name       TEXT,
  args_map        JSONB,            -- {"qty":"{{slots.quantity}}"}
  prerequisites   JSONB,            -- ["slots.quantity", "customer.id"]
  next_on_success INT,
  next_on_failure INT,
  next_intent     TEXT,
  created_at      BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_procedure_steps_proc ON ai_procedure_steps (procedure_id, step_no);

CREATE TABLE IF NOT EXISTS ai_message_feedback (
  id               TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL DEFAULT app_tenant_or_default(),
  message_id       TEXT NOT NULL,
  session_id       TEXT,
  feedback         TEXT CHECK (feedback IN ('up','down','correction')),
  corrected_intent TEXT,
  corrected_reply  TEXT,
  note             TEXT,
  created_by       TEXT,
  created_at       BIGINT NOT NULL,
  updated_at       BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_ai_message_feedback_msg ON ai_message_feedback (tenant_id, message_id);

CREATE TABLE IF NOT EXISTS ai_reply_drafts (
  id               TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL DEFAULT app_tenant_or_default(),
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','corrected','discarded')),
  session_id       TEXT,
  outbound_message_id TEXT,         -- ai_messages row the agent wrote
  conversation_id  TEXT,
  contact_number   TEXT,
  customer_id      TEXT,
  user_text        TEXT NOT NULL,
  draft_reply      TEXT,
  predicted_intent TEXT,
  prev_intent      TEXT,
  next_intent      TEXT,
  scope            TEXT,
  confidence       NUMERIC,
  slots            JSONB,
  tool_runs        JSONB,
  final_reply      TEXT,
  final_intent     TEXT,
  reviewer         TEXT,
  sms_message_id   TEXT,
  created_at       BIGINT NOT NULL,
  updated_at       BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_reply_drafts_status ON ai_reply_drafts (tenant_id, status, created_at);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_intent_versions','ai_intent_proposals','ai_procedures','ai_procedure_steps',
                           'ai_message_feedback','ai_reply_drafts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO alayon_app', t);
  END LOOP;
END $$;
REVOKE DELETE ON ai_intent_versions FROM alayon_app;
