-- Per-store scenarios with goals, and the personas that play the customer in a simulation.
-- The file scenarios in data/scenarios stay as read-only templates a store can copy.
CREATE TABLE IF NOT EXISTS ai_personas (
  id              text PRIMARY KEY,
  tenant_id       text NOT NULL DEFAULT app_tenant_or_default() REFERENCES tenants(id),
  label           text NOT NULL,
  contact_number  text,
  answers         jsonb NOT NULL DEFAULT '{}'::jsonb,
  note            text,
  created_by      text,
  created_at      bigint NOT NULL,
  updated_at      bigint NOT NULL,
  deleted_at      bigint
);
CREATE INDEX IF NOT EXISTS idx_ai_personas_tenant ON ai_personas (tenant_id, updated_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS ai_scenarios (
  id              text PRIMARY KEY,
  tenant_id       text NOT NULL DEFAULT app_tenant_or_default() REFERENCES tenants(id),
  title           text NOT NULL,
  category        text NOT NULL DEFAULT 'custom',
  description     text,
  persona_id      text,
  turns           jsonb NOT NULL DEFAULT '[]'::jsonb,
  goal            jsonb NOT NULL DEFAULT '{}'::jsonb,
  modes           text[] NOT NULL DEFAULT ARRAY['strict', 'open', 'training'],
  template_id     text,
  created_by      text,
  created_at      bigint NOT NULL,
  updated_at      bigint NOT NULL,
  deleted_at      bigint
);
CREATE INDEX IF NOT EXISTS idx_ai_scenarios_tenant ON ai_scenarios (tenant_id, updated_at DESC) WHERE deleted_at IS NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ai_personas', 'ai_scenarios'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO alayon_app', t);
  END LOOP;
END $$;
