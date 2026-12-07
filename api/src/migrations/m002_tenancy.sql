-- =====================================================================
-- m002_tenancy.sql — tenants, stores, tenant_users, tenant_id + RLS
--
-- Apply with:  npm run migrate      (runs inside one transaction)
--
-- What it does
--   * Adds tenants / stores / tenant_users.
--   * Creates the first tenant 'tnt_alayon' and assigns every existing row
--     and every existing user to it.
--   * Adds tenant_id (NOT NULL, indexed) to every business and ai_* table,
--     enables row-level security, and adds one policy per table:
--       tenant_id = app_tenant()   where app_tenant() reads the
--       transaction-local setting app.tenant_id that src/db.js sets.
--   * Creates the NOLOGIN role alayon_app that the API should connect as.
--     RLS does not apply to superusers or the table owner, so isolation is
--     only enforced once DATABASE_URL uses alayon_app (see docs/tenancy.md).
--   * Legacy writers that set no tenant (the GSM worker) still get
--     'tnt_alayon' through the column default until the modem→tenant map
--     lands in the GSM gateway rewrite.
-- =====================================================================

CREATE OR REPLACE FUNCTION app_tenant() RETURNS TEXT
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '') $$;

-- Default for tenant_id columns: the request's tenant, else the first tenant
-- (only reachable by legacy writers that bypass RLS as owner/superuser).
CREATE OR REPLACE FUNCTION app_tenant_or_default() RETURNS TEXT
  LANGUAGE sql STABLE
  AS $$ SELECT COALESCE(NULLIF(current_setting('app.tenant_id', true), ''), 'tnt_alayon') $$;

CREATE TABLE IF NOT EXISTS tenants (
  id          TEXT PRIMARY KEY CHECK (id ~ '^[a-z0-9_-]{3,64}$'),
  name        TEXT NOT NULL,
  plan        TEXT,
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','closed')),
  settings    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  deleted_at  BIGINT
);

CREATE TABLE IF NOT EXISTS stores (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL DEFAULT app_tenant_or_default() REFERENCES tenants(id),
  name        TEXT NOT NULL,
  address     JSONB,
  timezone    TEXT NOT NULL DEFAULT 'Asia/Manila',
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  deleted_at  BIGINT
);

CREATE TABLE IF NOT EXISTS tenant_users (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id),
  user_id     TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('owner','manager','trainer','cashier','rider')),
  store_ids   TEXT[],                       -- NULL = all stores
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  deleted_at  BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_tenant_users_live
  ON tenant_users (tenant_id, user_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_tenant_users_user ON tenant_users (user_id) WHERE deleted_at IS NULL;

INSERT INTO tenants (id, name, plan, created_at, updated_at)
VALUES ('tnt_alayon', 'Alayon', 'internal',
        (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT, (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT)
ON CONFLICT (id) DO NOTHING;

INSERT INTO stores (id, tenant_id, name, created_at, updated_at)
VALUES ('str_alayon_main', 'tnt_alayon', 'Main store',
        (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT, (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT)
ON CONFLICT (id) DO NOTHING;

-- Every existing user joins the first tenant with their current role.
INSERT INTO tenant_users (id, tenant_id, user_id, role, created_at, updated_at)
SELECT 'tu_' || u.id, 'tnt_alayon', u.id,
       CASE WHEN u.role IN ('owner','manager','trainer','cashier','rider') THEN u.role
            WHEN u.role = 'admin' THEN 'owner'
            ELSE 'rider' END,
       (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT, (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
  FROM users u
 WHERE u.deleted_at IS NULL
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------
-- tenant_id + RLS on every tenant-owned table
-- ---------------------------------------------------------------------
DO $$
DECLARE
  t TEXT;
  tenant_tables TEXT[] := ARRAY[
    'customers','addresses','products','inventory','jug_movements','orders',
    'order_items','payments','customer_water_profiles','sms_conversations',
    'sms_messages','sms_templates','sms_settings','user_location','audit_logs',
    'ai_settings','ai_intents','ai_training','ai_sessions','ai_messages',
    'session_events','stores','tenant_users'
  ];
BEGIN
  FOREACH t IN ARRAY tenant_tables LOOP
    IF to_regclass(t) IS NULL THEN
      RAISE NOTICE 'skipping missing table %', t;
      CONTINUE;
    END IF;
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS tenant_id TEXT', t);
    EXECUTE format('UPDATE %I SET tenant_id = %L WHERE tenant_id IS NULL', t, 'tnt_alayon');
    EXECUTE format('ALTER TABLE %I ALTER COLUMN tenant_id SET DEFAULT app_tenant_or_default()', t);
    EXECUTE format('ALTER TABLE %I ALTER COLUMN tenant_id SET NOT NULL', t);
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I (tenant_id)', 'idx_' || t || '_tenant', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
  END LOOP;
END $$;

-- store_id where the spec asks for it (nullable until stores are in use).
ALTER TABLE orders       ADD COLUMN IF NOT EXISTS store_id TEXT;
ALTER TABLE inventory    ADD COLUMN IF NOT EXISTS store_id TEXT;
ALTER TABLE payments     ADD COLUMN IF NOT EXISTS store_id TEXT;
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS store_id TEXT;
ALTER TABLE ai_sessions  ADD COLUMN IF NOT EXISTS store_id TEXT;

-- Settings: one row per tenant instead of a global singleton.
ALTER TABLE ai_settings DROP CONSTRAINT IF EXISTS ai_settings_singleton;
ALTER TABLE ai_settings DROP CONSTRAINT IF EXISTS ai_settings_id_check;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_ai_settings_tenant ON ai_settings (tenant_id);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_sms_settings_tenant ON sms_settings (tenant_id);
ALTER TABLE sms_settings ALTER COLUMN id DROP DEFAULT;

-- Intent names are unique per tenant, not globally.
DROP INDEX IF EXISTS uniq_ai_intents_name;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_ai_intents_tenant_name
  ON ai_intents (tenant_id, name) WHERE deleted_at IS NULL;

-- Views must apply the caller's RLS, not the owner's (PG15+).
DO $$
BEGIN
  IF to_regclass('ai_customers_summary') IS NOT NULL THEN
    EXECUTE 'ALTER VIEW ai_customers_summary SET (security_invoker = true)';
  END IF;
END $$;

-- ---------------------------------------------------------------------
-- The API's database role. Give it a password and point DATABASE_URL at it:
--   ALTER ROLE alayon_app LOGIN PASSWORD '...';
-- ---------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'alayon_app') THEN
    CREATE ROLE alayon_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO alayon_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO alayon_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO alayon_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO alayon_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO alayon_app;
-- Tenants and users are global; the app may read them but not rewrite tenants.
REVOKE INSERT, UPDATE, DELETE ON tenants FROM alayon_app;
REVOKE UPDATE, DELETE ON schema_migrations FROM alayon_app;

-- Login needs a user's memberships before any tenant is known. This function
-- runs as its owner (bypassing RLS) and returns only that user's rows.
CREATE OR REPLACE FUNCTION user_memberships(p_user_id TEXT)
  RETURNS TABLE (tenant_id TEXT, role TEXT)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
  AS $$
    SELECT tu.tenant_id, tu.role
      FROM tenant_users tu
      JOIN tenants t ON t.id = tu.tenant_id AND t.status = 'active' AND t.deleted_at IS NULL
     WHERE tu.user_id = p_user_id AND tu.deleted_at IS NULL
  $$;
REVOKE ALL ON FUNCTION user_memberships(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION user_memberships(TEXT) TO alayon_app;
