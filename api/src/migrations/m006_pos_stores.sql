-- m006_pos_stores.sql
-- One AI tenant per Alayon POS store, POS sign-in for the studio, and stored
-- scenario (eval) runs for the agent-loop reports.
--
-- The API connects as alayon_app, which may read `tenants` but not write it.
-- The SECURITY DEFINER functions below are the only way it creates a tenant or
-- records which POS store a tenant is: they take fixed arguments, so the app
-- cannot change anything else about other tenants.

CREATE OR REPLACE FUNCTION app_create_tenant(p_id TEXT, p_name TEXT, p_settings JSONB)
  RETURNS BOOLEAN
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
  AS $$
DECLARE created BOOLEAN;
BEGIN
  INSERT INTO tenants (id, name, plan, status, settings, created_at, updated_at)
  VALUES (p_id, p_name, 'pos', 'active', COALESCE(p_settings, '{}'::jsonb),
          (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT, (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT)
  ON CONFLICT (id) DO NOTHING;
  GET DIAGNOSTICS created = ROW_COUNT;
  RETURN created;
END $$;
REVOKE ALL ON FUNCTION app_create_tenant(TEXT, TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_create_tenant(TEXT, TEXT, JSONB) TO alayon_app;

-- Merge POS facts (pos_store_id, slug, business type, …) into tenants.settings.
CREATE OR REPLACE FUNCTION app_tenant_set_pos(p_id TEXT, p_patch JSONB)
  RETURNS VOID
  LANGUAGE sql SECURITY DEFINER SET search_path = public
  AS $$
    UPDATE tenants
       SET settings = COALESCE(settings, '{}'::jsonb) || jsonb_strip_nulls(p_patch),
           updated_at = (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
     WHERE id = p_id;
  $$;
REVOKE ALL ON FUNCTION app_tenant_set_pos(TEXT, JSONB) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_tenant_set_pos(TEXT, JSONB) TO alayon_app;

-- A POS store maps to at most one tenant.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_tenants_pos_store
  ON tenants ((settings->>'pos_store_id'))
  WHERE settings ? 'pos_store_id' AND deleted_at IS NULL;

-- Users signed in through the POS: users.id = 'pos_<POS user id>'.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_users_pos_user
  ON users ((metadata->>'pos_user_id'))
  WHERE metadata ? 'pos_user_id' AND deleted_at IS NULL;

-- Agent-loop reports read outbound turns per tenant by time.
CREATE INDEX IF NOT EXISTS idx_ai_messages_tenant_dir_time
  ON ai_messages (tenant_id, direction, created_at DESC) WHERE deleted_at IS NULL;

-- Scenario runs: scripted multi-turn conversations played through the live agent.
CREATE TABLE IF NOT EXISTS ai_eval_runs (
  id           TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL DEFAULT app_tenant_or_default() REFERENCES tenants(id),
  kind         TEXT NOT NULL DEFAULT 'scenarios',
  status       TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','passed','failed','error','cancelled')),
  label        TEXT,
  created_by   TEXT,
  options      JSONB NOT NULL DEFAULT '{}'::jsonb,
  summary      JSONB NOT NULL DEFAULT '{}'::jsonb,
  results      JSONB NOT NULL DEFAULT '[]'::jsonb,
  error        TEXT,
  started_at   BIGINT NOT NULL,
  finished_at  BIGINT,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_eval_runs_tenant ON ai_eval_runs (tenant_id, created_at DESC);
ALTER TABLE ai_eval_runs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ai_eval_runs;
CREATE POLICY tenant_isolation ON ai_eval_runs USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
GRANT SELECT, INSERT, UPDATE ON ai_eval_runs TO alayon_app;
