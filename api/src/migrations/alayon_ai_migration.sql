-- Alayon complete PostgreSQL schema migration (offline-first compatible)
-- Mirrors src1/database/migrations.ts column-for-column so the RN SQLite
-- client can push/pull without transform layers.
--
-- Rules enforced here:
--   * Every column in the SQLite schema exists in Postgres with the same
--     name and compatible type.
--   * BIGINT = epoch milliseconds (matches SQLite INTEGER).
--   * BOOL is stored as INTEGER (0|1) to match SQLite.
--   * JSONB replaces SQLite TEXT-with-JSON.
--   * TEXT[] replaces SQLite TEXT-with-JSON-array.
--   * No NOT NULL on columns that are nullable in SQLite; instead, the
--     server applies defaults on insert so older clients stay compatible.
--   * `sender_id` / `sender_name` exist on sms_messages (offline v3 folded
--     into v1 on the client).
--
-- Requires PostgreSQL 15+ with pgvector.

BEGIN;

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- =========================================================
-- Core application tables (16 tables) -- offline-first mirror
-- =========================================================

CREATE TABLE IF NOT EXISTS users (
  id             TEXT PRIMARY KEY,
  username       TEXT,
  first_name     TEXT,
  last_name      TEXT,
  email          TEXT,
  phone          TEXT,
  password_hash  TEXT,
  password       TEXT,
  role           TEXT DEFAULT 'rider',
  otp            TEXT,
  otp_expiry     BIGINT,
  profile_image  TEXT,
  address        TEXT,
  latitude       NUMERIC,
  longitude      NUMERIC,
  metadata       JSONB,
  created_at     BIGINT NOT NULL,
  updated_at     BIGINT NOT NULL,
  deleted_at     BIGINT
);

-- One-time reconciliation for existing installs where username was NOT NULL
ALTER TABLE users ALTER COLUMN username DROP NOT NULL;

CREATE TABLE IF NOT EXISTS customers (
  id             TEXT PRIMARY KEY,
  first_name     TEXT,
  last_name      TEXT,
  phone          TEXT,
  email          TEXT,
  note           TEXT,
  status         TEXT DEFAULT 'active',
  is_subscribed  INTEGER DEFAULT 0,
  metadata       JSONB,
  created_at     BIGINT NOT NULL,
  updated_at     BIGINT NOT NULL,
  deleted_at     BIGINT
);

CREATE TABLE IF NOT EXISTS addresses (
  id            TEXT PRIMARY KEY,
  customer_id   TEXT,
  label         TEXT,
  address       TEXT,
  landmark      TEXT,
  municipality  TEXT,
  barangay      TEXT,
  latitude      NUMERIC,
  longitude     NUMERIC,
  is_default    INTEGER DEFAULT 0,
  metadata      JSONB,
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL,
  deleted_at    BIGINT
);

-- Reconcile NOT NULLs that block offline inserts (client allows NULLs).
ALTER TABLE addresses ALTER COLUMN customer_id DROP NOT NULL;
ALTER TABLE addresses ALTER COLUMN address     DROP NOT NULL;
ALTER TABLE addresses ALTER COLUMN municipality DROP NOT NULL;
ALTER TABLE addresses ALTER COLUMN barangay    DROP NOT NULL;

CREATE TABLE IF NOT EXISTS products (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL,
  description           TEXT,
  price                 NUMERIC,
  is_jug_product        INTEGER DEFAULT 1,
  jug_capacity_liters   NUMERIC,
  metadata              JSONB,
  created_at            BIGINT NOT NULL,
  updated_at            BIGINT NOT NULL,
  deleted_at            BIGINT
);

ALTER TABLE products ALTER COLUMN price DROP NOT NULL;

CREATE TABLE IF NOT EXISTS inventory (
  id                    TEXT PRIMARY KEY,
  product_id            TEXT NOT NULL,
  empty_jugs            INTEGER DEFAULT 0,
  refilled_jugs         INTEGER DEFAULT 0,
  reserved_jugs         INTEGER DEFAULT 0,
  sold_jugs_total       INTEGER DEFAULT 0,
  returned_jugs_total   INTEGER DEFAULT 0,
  initial_empty_jugs    INTEGER,
  reorder_point         INTEGER,
  min_stock_level       INTEGER,
  max_stock_level       INTEGER,
  last_restock_date     BIGINT,
  quantity_on_hand      INTEGER DEFAULT 0,
  quantity_reserved     INTEGER DEFAULT 0,
  metadata              JSONB,
  created_at            BIGINT NOT NULL,
  updated_at            BIGINT NOT NULL,
  deleted_at            BIGINT
);

-- Offline client allows product_id NULL in jug_movements; make inventory.product_id
-- remain required server-side but allow offline-queued movements to be inserted:
CREATE TABLE IF NOT EXISTS jug_movements (
  id              TEXT PRIMARY KEY,
  inventory_id    TEXT,
  product_id      TEXT,
  type            TEXT,
  qty             INTEGER DEFAULT 0,
  empty_delta     INTEGER DEFAULT 0,
  refilled_delta  INTEGER DEFAULT 0,
  reserved_delta  INTEGER DEFAULT 0,
  order_id        TEXT,
  customer_id     TEXT,
  note            TEXT,
  actor_id        TEXT,
  actor_name      TEXT,
  metadata        JSONB,
  created_at      BIGINT,
  updated_at      BIGINT NOT NULL,
  deleted_at      BIGINT
);

-- Reconcile columns added to SQLite v1 but missing from the old Postgres table
ALTER TABLE jug_movements ADD COLUMN IF NOT EXISTS empty_delta    INTEGER DEFAULT 0;
ALTER TABLE jug_movements ADD COLUMN IF NOT EXISTS refilled_delta INTEGER DEFAULT 0;
ALTER TABLE jug_movements ADD COLUMN IF NOT EXISTS reserved_delta INTEGER DEFAULT 0;

CREATE TABLE IF NOT EXISTS orders (
  id                       TEXT PRIMARY KEY,
  customer_id              TEXT,
  rider_id                 TEXT,
  address_id               TEXT,
  order_number             TEXT,
  order_date               BIGINT,
  status                   TEXT DEFAULT 'pending',
  total_amount             NUMERIC DEFAULT 0,
  order_quantity           INTEGER DEFAULT 0,
  retrieved_cans           INTEGER DEFAULT 0,
  notes                    TEXT,
  latitude                 NUMERIC,
  longitude                NUMERIC,
  delivery_date            BIGINT,
  estimated_delivery_time  TEXT,
  completed_at             BIGINT,
  metadata                 JSONB,
  created_at               BIGINT NOT NULL,
  updated_at               BIGINT NOT NULL,
  deleted_at               BIGINT
);

-- Offline client defaults order_date/status/total_amount/order_quantity but
-- allows them NULL on queued rows. Drop NOT NULL to keep inserts safe.
ALTER TABLE orders ALTER COLUMN order_date      DROP NOT NULL;
ALTER TABLE orders ALTER COLUMN status          DROP NOT NULL;
ALTER TABLE orders ALTER COLUMN status          SET DEFAULT 'pending';
ALTER TABLE orders ALTER COLUMN total_amount    DROP NOT NULL;
ALTER TABLE orders ALTER COLUMN total_amount    SET DEFAULT 0;
ALTER TABLE orders ALTER COLUMN order_quantity  DROP NOT NULL;
ALTER TABLE orders ALTER COLUMN order_quantity  SET DEFAULT 0;
ALTER TABLE orders ALTER COLUMN retrieved_cans  SET DEFAULT 0;

CREATE TABLE IF NOT EXISTS order_items (
  id           TEXT PRIMARY KEY,
  order_id     TEXT NOT NULL,
  product_id   TEXT NOT NULL,
  quantity     INTEGER DEFAULT 0,
  unit_price   NUMERIC DEFAULT 0,
  discount     NUMERIC DEFAULT 0,
  total_price  NUMERIC DEFAULT 0,
  metadata     JSONB,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL,
  deleted_at   BIGINT
);

ALTER TABLE order_items ALTER COLUMN quantity    DROP NOT NULL;
ALTER TABLE order_items ALTER COLUMN quantity    SET DEFAULT 0;
ALTER TABLE order_items ALTER COLUMN unit_price  DROP NOT NULL;
ALTER TABLE order_items ALTER COLUMN unit_price  SET DEFAULT 0;
ALTER TABLE order_items ALTER COLUMN total_price DROP NOT NULL;
ALTER TABLE order_items ALTER COLUMN total_price SET DEFAULT 0;

CREATE TABLE IF NOT EXISTS payments (
  id                TEXT PRIMARY KEY,
  customer_id       TEXT,
  order_id          TEXT,
  amount            NUMERIC DEFAULT 0,
  payment_method    TEXT,
  payment_date      BIGINT,
  reference_number  TEXT,
  status            TEXT DEFAULT 'completed',
  metadata          JSONB,
  created_at        BIGINT NOT NULL,
  updated_at        BIGINT NOT NULL,
  deleted_at        BIGINT
);

ALTER TABLE payments ALTER COLUMN amount          DROP NOT NULL;
ALTER TABLE payments ALTER COLUMN amount          SET DEFAULT 0;
ALTER TABLE payments ALTER COLUMN payment_method  DROP NOT NULL;
ALTER TABLE payments ALTER COLUMN payment_date    DROP NOT NULL;
ALTER TABLE payments ALTER COLUMN status          DROP NOT NULL;
ALTER TABLE payments ALTER COLUMN status          SET DEFAULT 'completed';
ALTER TABLE payments ALTER COLUMN customer_id     DROP NOT NULL;

CREATE TABLE IF NOT EXISTS customer_water_profiles (
  id                         TEXT PRIMARY KEY,
  customer_id                TEXT NOT NULL,
  credit_limit               NUMERIC,
  consumption_per_day        NUMERIC,
  preferred_container_type   TEXT,
  preferred_delivery_day     TEXT,
  auto_reorder               INTEGER DEFAULT 0,
  reorder_threshold_percent  NUMERIC,
  refill_credit_earned       NUMERIC DEFAULT 0,
  refill_credit_used         NUMERIC DEFAULT 0,
  default_stocking_level     INTEGER,
  custom_price               NUMERIC,
  metadata                   JSONB,
  created_at                 BIGINT NOT NULL,
  updated_at                 BIGINT NOT NULL,
  deleted_at                 BIGINT
);

CREATE TABLE IF NOT EXISTS sms_conversations (
  id                 TEXT PRIMARY KEY,
  customer_id        TEXT,
  contact_number     TEXT,
  contact_name       TEXT,
  last_message       TEXT,
  last_message_time  BIGINT,
  unread_count       INTEGER DEFAULT 0,
  status             TEXT DEFAULT 'active',
  created_at         BIGINT NOT NULL,
  updated_at         BIGINT NOT NULL,
  deleted_at         BIGINT
);

-- CRITICAL FIX: sender_id / sender_name were added to SQLite v1 but never
-- pushed to Postgres. The offline client will send them; without these columns
-- every inbound SMS message sync fails with "column does not exist".
CREATE TABLE IF NOT EXISTS sms_messages (
  id                     TEXT PRIMARY KEY,
  conversation_id        TEXT,
  customer_id            TEXT,
  contact_number         TEXT,
  direction              TEXT,
  message                TEXT,
  is_flash               INTEGER DEFAULT 0,
  status                 TEXT DEFAULT 'pending',
  sent_at                BIGINT,
  delivered_at           BIGINT,
  read_at                BIGINT,
  error_message          TEXT,
  processing_started_at  BIGINT,
  retry_count            INTEGER DEFAULT 0,
  sender_id              TEXT,
  sender_name            TEXT,
  created_at             BIGINT NOT NULL,
  updated_at             BIGINT NOT NULL,
  deleted_at             BIGINT
);

-- Reconcile existing installs where the AI processing columns already exist.
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS sender_id             TEXT;
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS sender_name           TEXT;
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS processing_started_at BIGINT;
ALTER TABLE sms_messages ADD COLUMN IF NOT EXISTS retry_count           INTEGER DEFAULT 0;

-- Relax NOT NULLs that the offline client allows to be NULL.
ALTER TABLE sms_messages ALTER COLUMN conversation_id DROP NOT NULL;
ALTER TABLE sms_messages ALTER COLUMN contact_number  DROP NOT NULL;
ALTER TABLE sms_messages ALTER COLUMN direction       DROP NOT NULL;
ALTER TABLE sms_messages ALTER COLUMN message         DROP NOT NULL;

CREATE TABLE IF NOT EXISTS sms_templates (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  content      TEXT NOT NULL,
  category     TEXT DEFAULT 'custom',
  is_default   INTEGER DEFAULT 0,
  usage_count  INTEGER DEFAULT 0,
  metadata     JSONB,
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL,
  deleted_at   BIGINT
);

CREATE TABLE IF NOT EXISTS sms_settings (
  id                     TEXT PRIMARY KEY DEFAULT 'default',
  auto_reply_enabled     INTEGER DEFAULT 0,
  auto_reply_message     TEXT,
  notification_enabled   INTEGER DEFAULT 1,
  max_messages_per_day   INTEGER DEFAULT 100,
  created_at             BIGINT NOT NULL,
  updated_at             BIGINT NOT NULL,
  deleted_at             BIGINT
);

CREATE TABLE IF NOT EXISTS user_location (
  id           TEXT PRIMARY KEY,
  user_id      TEXT,
  latitude     NUMERIC,
  longitude    NUMERIC,
  accuracy     NUMERIC,
  speed        NUMERIC,
  heading      NUMERIC,
  altitude     NUMERIC,
  captured_at  BIGINT,
  source       TEXT DEFAULT 'watch',
  created_at   BIGINT NOT NULL,
  updated_at   BIGINT NOT NULL,
  deleted_at   BIGINT
);

-- Offline client allows NULL lat/lng in queued locations; capture may be
-- pre-resolved. Keep them nullable server-side.
ALTER TABLE user_location ALTER COLUMN latitude    DROP NOT NULL;
ALTER TABLE user_location ALTER COLUMN longitude   DROP NOT NULL;
ALTER TABLE user_location ALTER COLUMN captured_at DROP NOT NULL;

CREATE TABLE IF NOT EXISTS audit_logs (
  id            TEXT PRIMARY KEY,
  user_id       TEXT,
  user_name     TEXT,
  user_role     TEXT,
  action        TEXT NOT NULL,
  entity_table  TEXT NOT NULL,
  entity_id     TEXT,
  entity_label  TEXT,
  changes       JSONB,
  ip_address    TEXT,
  device_id     TEXT,
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL,
  deleted_at    BIGINT
);

-- =========================================================
-- AI tables (unchanged except where noted)
-- =========================================================

CREATE TABLE IF NOT EXISTS ai_settings (
  id                     TEXT PRIMARY KEY DEFAULT 'default',
  enabled                BOOLEAN NOT NULL DEFAULT TRUE,
  auto_respond           BOOLEAN NOT NULL DEFAULT FALSE,

  default_model_id       TEXT,
  default_model          TEXT,
  fallback_model_id      TEXT,
  fallback_prompt        TEXT,
  embed_model            TEXT NOT NULL DEFAULT 'nomic-embed-text',

  allowed_topics         JSONB NOT NULL DEFAULT '[]'::jsonb,
  allowed_commands       JSONB NOT NULL DEFAULT '[]'::jsonb,
  handoff_guidance       TEXT,

  confidence_threshold   NUMERIC NOT NULL DEFAULT 0.35,
  ambiguity_gap          NUMERIC NOT NULL DEFAULT 0.04,
  rag_neighbors          INT NOT NULL DEFAULT 30,
  rag_examples           INT NOT NULL DEFAULT 4,
  rag_min_score          NUMERIC NOT NULL DEFAULT 0.30,

  max_response_length    INT NOT NULL DEFAULT 480,
  temperature            NUMERIC NOT NULL DEFAULT 0.15,
  fallback_message       TEXT,
  response_style         TEXT,

  slots                  JSONB NOT NULL DEFAULT '[]'::jsonb,
  kinds                  JSONB NOT NULL DEFAULT '[]'::jsonb,

  training_mode          BOOLEAN NOT NULL DEFAULT FALSE,
  metadata               JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at             BIGINT NOT NULL,
  updated_at             BIGINT NOT NULL,
  deleted_at             BIGINT,

  CONSTRAINT ai_settings_singleton CHECK (id = 'default')
);

CREATE TABLE IF NOT EXISTS ai_intents (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL,
  scope                 TEXT NOT NULL DEFAULT 'general',
  description           TEXT,
  priority              INT NOT NULL DEFAULT 0,

  model_name            TEXT,
  system_prompt         TEXT NOT NULL DEFAULT '',
  response_template     TEXT,
  temperature           NUMERIC NOT NULL DEFAULT 0.15,
  confidence_threshold  NUMERIC,

  flow_mode             TEXT NOT NULL DEFAULT 'guided',
  is_terminal           BOOLEAN NOT NULL DEFAULT FALSE,
  next_intents          TEXT[] NOT NULL DEFAULT '{}',
  exit_prompt           TEXT,
  fallback_intent       TEXT,
  fallback_message      TEXT,

  slot_schema           JSONB NOT NULL DEFAULT '[]'::jsonb,

  tool_name             TEXT,
  tool_payload_map      JSONB NOT NULL DEFAULT '{}'::jsonb,
  requires_tool         BOOLEAN NOT NULL DEFAULT FALSE,

  confirmation_required BOOLEAN NOT NULL DEFAULT FALSE,
  confirmation_template TEXT,

  examples              JSONB NOT NULL DEFAULT '[]'::jsonb,

  is_active             BOOLEAN NOT NULL DEFAULT TRUE,
  metadata              JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at            BIGINT NOT NULL,
  updated_at            BIGINT NOT NULL,
  deleted_at            BIGINT
);

CREATE TABLE IF NOT EXISTS ai_models (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  scope          TEXT NOT NULL DEFAULT 'general',
  dialect        TEXT,
  intents        TEXT[] NOT NULL DEFAULT '{}',
  system_prompt  TEXT NOT NULL DEFAULT '',
  examples       JSONB NOT NULL DEFAULT '[]'::jsonb,
  model_name     TEXT,
  temperature    NUMERIC NOT NULL DEFAULT 0.20,
  is_active      BOOLEAN NOT NULL DEFAULT TRUE,
  is_default     BOOLEAN NOT NULL DEFAULT FALSE,
  metadata       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at     BIGINT NOT NULL,
  updated_at     BIGINT NOT NULL,
  deleted_at     BIGINT
);

CREATE TABLE IF NOT EXISTS ai_training (
  id                TEXT PRIMARY KEY,
  intent            TEXT,
  scope             TEXT NOT NULL DEFAULT 'general',
  kind              TEXT NOT NULL DEFAULT 'example',
  dialect           TEXT NOT NULL DEFAULT 'any',

  user_text         TEXT NOT NULL,
  response_text     TEXT,
  context_text      TEXT,

  prev_intent       TEXT,
  current_intent    TEXT,
  next_intent       TEXT,
  rag_prefix        TEXT,
  embed_text        TEXT,

  embedding         VECTOR(768),

  source            TEXT NOT NULL DEFAULT 'manual',
  source_message_id TEXT,
  model_id          TEXT,
  quality           NUMERIC NOT NULL DEFAULT 1.0,
  is_active         BOOLEAN NOT NULL DEFAULT TRUE,
  metadata          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        BIGINT NOT NULL,
  updated_at        BIGINT NOT NULL,
  deleted_at        BIGINT
);

CREATE TABLE IF NOT EXISTS ai_sessions (
  id                TEXT PRIMARY KEY,
  customer_id       TEXT,
  contact_number    TEXT,
  conversation_id   TEXT,
  dialect           TEXT NOT NULL DEFAULT 'english',

  current_intent    TEXT,
  current_scope     TEXT,
  prev_intent       TEXT,
  next_intent       TEXT,
  next_scope        TEXT,
  slots             JSONB NOT NULL DEFAULT '{}'::jsonb,
  flow_state        JSONB NOT NULL DEFAULT '{}'::jsonb,
  awaiting          TEXT,

  pending_action    JSONB,

  recent_replies    TEXT[] NOT NULL DEFAULT '{}',
  last_stage        TEXT,

  turn_count        INT NOT NULL DEFAULT 0,
  last_confidence   NUMERIC,
  last_active_at    BIGINT,
  tags              TEXT[] NOT NULL DEFAULT '{}',
  metadata          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        BIGINT NOT NULL,
  updated_at        BIGINT NOT NULL,
  deleted_at        BIGINT
);

CREATE TABLE IF NOT EXISTS ai_messages (
  id                TEXT PRIMARY KEY,
  conversation_id   TEXT,
  session_id        TEXT,
  customer_id       TEXT,
  contact_number    TEXT,

  direction         TEXT NOT NULL,
  message           TEXT,
  intent            TEXT,
  model_name        TEXT,
  meta              JSONB NOT NULL DEFAULT '{}'::jsonb,
  rag_promoted_id   TEXT,
  stage             TEXT,
  pass_no           INT NOT NULL DEFAULT 1,
  parent_id         TEXT,
  edited_at         BIGINT,
  created_at        BIGINT NOT NULL,
  updated_at        BIGINT NOT NULL,
  deleted_at        BIGINT
);

CREATE TABLE IF NOT EXISTS session_events (
  id          BIGSERIAL PRIMARY KEY,
  session_id  TEXT NOT NULL,
  from_intent TEXT,
  to_intent   TEXT,
  user_text   TEXT,
  created_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_from ON session_events(from_intent);

-- =========================================================
-- Core schema indexes
-- =========================================================

CREATE INDEX IF NOT EXISTS idx_users_updated             ON users(updated_at);
CREATE INDEX IF NOT EXISTS idx_users_deleted             ON users(deleted_at);

CREATE INDEX IF NOT EXISTS idx_products_jug
    ON products(is_jug_product) WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_inventory_product
    ON inventory(product_id) WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_inventory_low_stock
    ON inventory((refilled_jugs - reserved_jugs))
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_jm_product_time
    ON jug_movements(product_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jm_type_time
    ON jug_movements(type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jm_order
    ON jug_movements(order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_jm_customer
    ON jug_movements(customer_id) WHERE customer_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_jm_inventory_time
    ON jug_movements(inventory_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sms_messages_conversation
    ON sms_messages(conversation_id);
CREATE INDEX IF NOT EXISTS idx_sms_conversations_contact
    ON sms_conversations(contact_number);
CREATE INDEX IF NOT EXISTS idx_sms_messages_deleted
    ON sms_messages(deleted_at);
CREATE INDEX IF NOT EXISTS idx_sms_messages_customer_phone
    ON sms_messages(customer_id, contact_number);

CREATE INDEX IF NOT EXISTS idx_orders_customer
    ON orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_order_items_order
    ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_addresses_customer
    ON addresses(customer_id);
CREATE INDEX IF NOT EXISTS idx_payments_customer
    ON payments(customer_id);
CREATE INDEX IF NOT EXISTS idx_customers_deleted
    ON customers(deleted_at);

CREATE INDEX IF NOT EXISTS idx_user_location_user
    ON user_location(user_id);
CREATE INDEX IF NOT EXISTS idx_user_location_captured
    ON user_location(captured_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_user
    ON audit_logs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_entity
    ON audit_logs(entity_table, entity_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_action
    ON audit_logs(action, created_at DESC);

-- =========================================================
-- COLUMN RECONCILIATION (AI tables)
-- =========================================================

ALTER TABLE ai_settings ADD COLUMN IF NOT EXISTS default_model       TEXT;
ALTER TABLE ai_settings ADD COLUMN IF NOT EXISTS response_style      TEXT;
ALTER TABLE ai_settings ADD COLUMN IF NOT EXISTS fallback_model_id   TEXT;
ALTER TABLE ai_settings ADD COLUMN IF NOT EXISTS fallback_prompt     TEXT;
ALTER TABLE ai_settings ADD COLUMN IF NOT EXISTS slots               JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE ai_settings ADD COLUMN IF NOT EXISTS kinds               JSONB NOT NULL DEFAULT '[]'::jsonb;

UPDATE ai_settings
  SET default_model = default_model_id
WHERE id = 'default'
  AND default_model IS NULL
  AND default_model_id IS NOT NULL;

ALTER TABLE ai_intents ADD COLUMN IF NOT EXISTS priority              INT NOT NULL DEFAULT 0;
ALTER TABLE ai_intents ADD COLUMN IF NOT EXISTS fallback_intent       TEXT;
ALTER TABLE ai_intents ADD COLUMN IF NOT EXISTS fallback_message      TEXT;
ALTER TABLE ai_intents ADD COLUMN IF NOT EXISTS requires_tool         BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE ai_intents ADD COLUMN IF NOT EXISTS tool_payload_map      JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE ai_training ADD COLUMN IF NOT EXISTS prev_intent          TEXT;
ALTER TABLE ai_training ADD COLUMN IF NOT EXISTS current_intent       TEXT;
ALTER TABLE ai_training ADD COLUMN IF NOT EXISTS next_intent          TEXT;
ALTER TABLE ai_training ADD COLUMN IF NOT EXISTS rag_prefix           TEXT;
ALTER TABLE ai_training ADD COLUMN IF NOT EXISTS embed_text           TEXT;
ALTER TABLE ai_training ADD COLUMN IF NOT EXISTS model_id             TEXT;

ALTER TABLE ai_sessions ADD COLUMN IF NOT EXISTS customer_id          TEXT;
ALTER TABLE ai_sessions ADD COLUMN IF NOT EXISTS next_intent          TEXT;
ALTER TABLE ai_sessions ADD COLUMN IF NOT EXISTS next_scope           TEXT;
ALTER TABLE ai_sessions ADD COLUMN IF NOT EXISTS last_confidence      NUMERIC;
ALTER TABLE ai_sessions ADD COLUMN IF NOT EXISTS tags                 TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE ai_sessions ADD COLUMN IF NOT EXISTS flow_state           JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE ai_sessions ADD COLUMN IF NOT EXISTS pending_action       JSONB;

ALTER TABLE ai_messages ADD COLUMN IF NOT EXISTS rag_promoted_id      TEXT;
ALTER TABLE ai_messages ADD COLUMN IF NOT EXISTS model_name           TEXT;
ALTER TABLE ai_messages ADD COLUMN IF NOT EXISTS edited_at            BIGINT;

-- =========================================================
-- Foreign keys (guarded)
-- =========================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname = 'ai_messages'
      AND c.conname = 'ai_messages_session_id_fkey'
  ) THEN
    ALTER TABLE ai_messages
      ADD CONSTRAINT ai_messages_session_id_fkey
      FOREIGN KEY (session_id) REFERENCES ai_sessions(id) ON DELETE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname = 'ai_training'
      AND c.conname = 'ai_training_model_id_fkey'
  ) THEN
    ALTER TABLE ai_training
      ADD CONSTRAINT ai_training_model_id_fkey
      FOREIGN KEY (model_id) REFERENCES ai_models(id) ON DELETE SET NULL;
  END IF;
END $$;

ALTER TABLE ai_sessions DROP CONSTRAINT IF EXISTS ai_sessions_awaiting_check;
ALTER TABLE ai_sessions DROP CONSTRAINT IF EXISTS ai_sessions_stage_check;
ALTER TABLE ai_sessions DROP CONSTRAINT IF EXISTS ai_sessions_awaiting_check1;
ALTER TABLE ai_sessions DROP CONSTRAINT IF EXISTS ai_sessions_awaiting_enum;
ALTER TABLE ai_sessions DROP CONSTRAINT IF EXISTS ai_sessions_last_stage_check;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname = 'ai_messages'
      AND c.conname = 'ai_messages_direction_check'
  ) THEN
    ALTER TABLE ai_messages
      ADD CONSTRAINT ai_messages_direction_check
      CHECK (direction IN ('in','out'));
  END IF;
END $$;

-- =========================================================
-- Seed ai_settings singleton
-- =========================================================
INSERT INTO ai_settings (
  id, enabled, auto_respond, embed_model,
  confidence_threshold, ambiguity_gap, rag_neighbors, rag_examples,
  rag_min_score, max_response_length, temperature,
  fallback_message, kinds, slots,
  created_at, updated_at
) VALUES (
  'default',
  TRUE,
  FALSE,
  'nomic-embed-text',
  0.35,
  0.04,
  30,
  4,
  0.30,
  480,
  0.15,
  'Sorry, I''m not sure how to help with that. Let me connect you with a human.',
  '[
    {"value": "example",  "label": "Example",   "description": "Few-shot input->output pair"},
    {"value": "rag",      "label": "RAG Chunk", "description": "Knowledge chunk for retrieval"},
    {"value": "promoted", "label": "Promoted",  "description": "Verified user-assistant turn"},
    {"value": "faq",      "label": "FAQ",       "description": "Frequently asked question"},
    {"value": "feedback", "label": "Feedback",  "description": "User feedback signal"}
  ]'::jsonb,
  '[
    {"name": "contact_number", "label": "Contact Number", "type": "string",  "required": false, "prompt": "What is your contact number?"},
    {"name": "order_id",       "label": "Order ID",       "type": "string",  "required": false, "prompt": "Can I have your order ID?"},
    {"name": "quantity",       "label": "Quantity",       "type": "integer", "required": false, "prompt": "How many would you like?"}
  ]'::jsonb,
  (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
  (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
)
ON CONFLICT (id) DO NOTHING;

-- =========================================================
-- AI indexes
-- =========================================================
CREATE INDEX IF NOT EXISTS idx_customers_phone
  ON customers (phone) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_customers_email
  ON customers (email) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_customers_status
  ON customers (status) WHERE deleted_at IS NULL;

DROP INDEX IF EXISTS uniq_customers_phone_live;

CREATE UNIQUE INDEX IF NOT EXISTS uniq_ai_intents_name
  ON ai_intents (name) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_intents_scope
  ON ai_intents (scope) WHERE is_active AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_intents_priority
  ON ai_intents (priority DESC) WHERE is_active AND deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uniq_ai_models_name
  ON ai_models (name) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_models_scope_active
  ON ai_models (scope) WHERE is_active AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_models_default
  ON ai_models (is_default) WHERE is_default AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_models_role
  ON ai_models ((metadata->>'role')) WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ai_training_intent_kind
  ON ai_training (intent, kind) WHERE is_active AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_training_scope_kind
  ON ai_training (scope, kind) WHERE is_active AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_training_promoted
  ON ai_training (source_message_id) WHERE source_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ai_training_model
  ON ai_training (model_id) WHERE model_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ai_training_dialect
  ON ai_training (dialect) WHERE is_active AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_training_embedding
  ON ai_training USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS idx_ai_sessions_contact
  ON ai_sessions (contact_number) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_sessions_customer
  ON ai_sessions (customer_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_sessions_last_active
  ON ai_sessions (last_active_at DESC NULLS LAST) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_sessions_conversation
  ON ai_sessions (conversation_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_sessions_awaiting
  ON ai_sessions (awaiting) WHERE awaiting IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_sessions_customer_active
  ON ai_sessions (contact_number, last_active_at DESC NULLS LAST)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ai_messages_session
  ON ai_messages (session_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_messages_contact
  ON ai_messages (contact_number, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_messages_intent
  ON ai_messages (intent) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_messages_stage
  ON ai_messages (stage) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_ai_messages_parent
  ON ai_messages (parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ai_messages_meta_gin
  ON ai_messages USING gin (meta jsonb_path_ops) WHERE deleted_at IS NULL;

-- =========================================================
-- ai_customers_summary view
-- =========================================================
CREATE OR REPLACE VIEW ai_customers_summary AS
SELECT
  COALESCE(s.contact_number, s.customer_id, 'unknown') AS contact_key,
  MAX(s.contact_number)                                AS contact_number,
  MAX(s.customer_id)                                   AS customer_id,
  COUNT(*)::int                                        AS session_count,
  MAX(s.last_active_at)                                AS last_active_at,
  MAX(s.current_scope)                                 AS last_scope,
  MAX(s.current_intent)                                AS last_intent,
  SUM(s.turn_count)::int                               AS total_turns
FROM ai_sessions s
WHERE s.deleted_at IS NULL
GROUP BY COALESCE(s.contact_number, s.customer_id, 'unknown');

-- =========================================================
-- schema_migrations
-- =========================================================
CREATE TABLE IF NOT EXISTS schema_migrations (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  checksum     TEXT NOT NULL,
  applied_at   BIGINT NOT NULL,
  execution_ms INTEGER NOT NULL
);

INSERT INTO schema_migrations (id, name, checksum, applied_at, execution_ms)
VALUES (
  'alayon_complete_v1_offline',
  '001_alayon_complete_schema_offline.sql',
  'alayon-complete-v1-offline',
  (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT,
  0
)
ON CONFLICT (id) DO NOTHING;

COMMIT;
