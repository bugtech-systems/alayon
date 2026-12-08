CREATE TABLE IF NOT EXISTS ai_custom_tools (
  tenant_id text NOT NULL DEFAULT app_tenant_or_default() REFERENCES tenants(id),
  name text NOT NULL,
  connector text NOT NULL,
  description text NOT NULL,
  PRIMARY KEY (tenant_id, name)
);
ALTER TABLE ai_custom_tools ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ai_custom_tools
  USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_custom_tools TO alayon_app;
