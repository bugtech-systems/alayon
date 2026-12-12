-- One POS staff account per POS store for the AI agent (src/pos/agentAccounts.js).
--
-- POS users only open stores of their own business, so the one shared POS_EMAIL account cannot
-- work in another owner's store (the POS opens a different store and the client refuses it with
-- POS_STORE_MISMATCH). When an owner or admin signs in to the Studio, the AI creates (or resets)
-- a dedicated ADMIN staff user in each of their stores and keeps its sign-in here. The password
-- is AES-256-GCM encrypted with POS_AGENT_KEY (else a key derived from JWT_SECRET).
-- Global like tenants: the POS client reads it before any tenant is known.
CREATE TABLE IF NOT EXISTS pos_agent_accounts (
  store_id      TEXT PRIMARY KEY,
  tenant_id     TEXT,
  store_slug    TEXT,
  pos_user_id   TEXT,
  email         TEXT NOT NULL,
  secret        TEXT NOT NULL,
  created_by    TEXT,
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL,
  last_ok_at    BIGINT,
  last_error    TEXT
);
GRANT SELECT, INSERT, UPDATE, DELETE ON pos_agent_accounts TO alayon_app;
