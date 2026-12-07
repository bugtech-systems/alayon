-- m004_tool_guard.sql — idempotency keys and an append-only audit log for tool calls.

CREATE TABLE IF NOT EXISTS ai_tool_idempotency (
  tenant_id    TEXT NOT NULL DEFAULT app_tenant_or_default(),
  key          TEXT NOT NULL,
  tool         TEXT NOT NULL,
  actor        TEXT NOT NULL,
  args_hash    TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','failed')),
  result       JSONB,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, key)
);

CREATE TABLE IF NOT EXISTS ai_tool_audit (
  id           TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL DEFAULT app_tenant_or_default(),
  actor        TEXT,
  actor_role   TEXT,
  channel      TEXT,             -- mcp | rest | agent
  tool         TEXT NOT NULL,
  phase        TEXT NOT NULL CHECK (phase IN ('read','preview','commit','replay','denied','failed')),
  args         JSONB,            -- PII-masked
  ok           BOOLEAN,
  error        TEXT,
  idempotency_key TEXT,
  duration_ms  INTEGER,
  created_at   BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_tool_audit_tenant_time ON ai_tool_audit (tenant_id, created_at DESC);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_tool_idempotency','ai_tool_audit'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE ON ai_tool_idempotency TO alayon_app;
GRANT SELECT, INSERT ON ai_tool_audit TO alayon_app;
-- Append-only for the app role.
REVOKE UPDATE, DELETE, TRUNCATE ON ai_tool_audit FROM alayon_app;
REVOKE DELETE, TRUNCATE ON ai_tool_idempotency FROM alayon_app;
