-- m014_review_done.sql
-- Review › Inbox items a reviewer marked done: they leave the open list without approving or
-- rejecting anything (a rating already acted on, a proposal handled elsewhere).
CREATE TABLE IF NOT EXISTS ai_review_done (
  item_id     TEXT NOT NULL,
  tenant_id   TEXT NOT NULL DEFAULT app_tenant_or_default() REFERENCES tenants(id),
  done_by     TEXT,
  done_at     BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, item_id)
);
ALTER TABLE ai_review_done ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ai_review_done;
CREATE POLICY tenant_isolation ON ai_review_done USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alayon_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON ai_review_done TO alayon_app;
  END IF;
END $$;
