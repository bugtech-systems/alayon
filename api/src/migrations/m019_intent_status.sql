-- An Intent's status (draft, active, retired) is the one switch for whether the agent may use it.
-- is_active stays as a column for older readers, but it is now derived: this trigger keeps it equal
-- to status = 'active'. A writer that still sets only is_active moves status with it (true → active,
-- false → retired), so the two can never disagree again.
UPDATE ai_intents SET status = CASE WHEN is_active THEN 'active' ELSE 'retired' END
 WHERE (status = 'active') IS DISTINCT FROM is_active;

CREATE OR REPLACE FUNCTION ai_intents_status_sync() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.is_active IS DISTINCT FROM OLD.is_active THEN
    NEW.status := CASE WHEN NEW.is_active THEN 'active' ELSE 'retired' END;
  ELSIF TG_OP = 'INSERT' AND NEW.is_active IS FALSE AND NEW.status = 'active' THEN
    NEW.status := 'retired';
  END IF;
  NEW.is_active := (NEW.status = 'active');
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ai_intents_status_sync ON ai_intents;
CREATE TRIGGER ai_intents_status_sync BEFORE INSERT OR UPDATE ON ai_intents
  FOR EACH ROW EXECUTE FUNCTION ai_intents_status_sync();

CREATE INDEX IF NOT EXISTS idx_ai_intents_status ON ai_intents (tenant_id, status) WHERE deleted_at IS NULL;
