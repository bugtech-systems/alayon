-- Owner-written custom tools.
-- Until now a custom tool only pointed at a connector the server admin configured
-- (CUSTOM_TOOL_CONNECTORS). Owners can now write the call themselves:
--   kind 'api': an HTTP request (URL with {{arg}} placeholders, GET or POST, an optional
--               auth header kept in `secret`, which the API never returns).
--   kind 'sql': one read-only SELECT over this store's data, arguments bound as parameters.
-- `config` holds the definition; see api/src/tools/custom.js.
ALTER TABLE ai_custom_tools ALTER COLUMN connector DROP NOT NULL;
ALTER TABLE ai_custom_tools ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'connector';
ALTER TABLE ai_custom_tools ADD COLUMN IF NOT EXISTS config JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE ai_custom_tools ADD COLUMN IF NOT EXISTS secret TEXT;
ALTER TABLE ai_custom_tools ADD COLUMN IF NOT EXISTS updated_at BIGINT;
DO $$ BEGIN
  ALTER TABLE ai_custom_tools ADD CONSTRAINT ai_custom_tools_kind_check
    CHECK (kind IN ('connector', 'api', 'sql') AND (kind <> 'connector' OR connector IS NOT NULL));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- SQL tools run as this role inside a read-only transaction. It can read only the store
-- data below, and row-level security still limits every row to the open store. Users,
-- tenants, settings, audit logs and the custom tools themselves (which hold secrets) are
-- not readable.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alayon_tool_reader') THEN
    CREATE ROLE alayon_tool_reader NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;
GRANT alayon_tool_reader TO alayon_app;
GRANT USAGE ON SCHEMA public TO alayon_tool_reader;
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'customers', 'customer_water_profiles', 'addresses', 'products', 'inventory', 'orders',
    'order_items', 'payments', 'jug_movements', 'stores',
    'ai_sessions', 'ai_messages', 'ai_intents', 'ai_training', 'ai_procedures', 'ai_procedure_steps'
  ] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('GRANT SELECT ON %I TO alayon_tool_reader', t);
    END IF;
  END LOOP;
END $$;
