-- Per-store settings for the Alayon Studio default tools (api/src/tools/defaults.js).
-- A store may switch a default tool off (removed: the agent and intents can no longer call
-- it, and Studio can put it back), and may rewrite the description the agent reads when it
-- picks a tool, plus add its own guidance on using the tool and its results. The tool's POS
-- calls, arguments and confirmation rules stay as shipped. No row means the shipped tool.
CREATE TABLE IF NOT EXISTS ai_tool_settings (
  tenant_id text NOT NULL DEFAULT app_tenant_or_default() REFERENCES tenants(id),
  tool_name text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  description text,
  guidance text,
  updated_by text,
  updated_at bigint NOT NULL,
  PRIMARY KEY (tenant_id, tool_name),
  CHECK (description IS NULL OR length(description) BETWEEN 1 AND 600),
  CHECK (guidance IS NULL OR length(guidance) BETWEEN 1 AND 1000)
);
ALTER TABLE ai_tool_settings ENABLE ROW LEVEL SECURITY;
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON ai_tool_settings
    USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_tool_settings TO alayon_app;
