-- m015_default_tools.sql
-- Alayon Studio default tools replace the old tools (tools/defaults.js, RENAMED_TOOLS).
-- The Alayon Water tools over the AI database's own business tables, the SMS opt-in and the
-- referral tools are gone; the POS-backed tools keep working under snake_case names
-- (water.order.create → order_create, water.products.list → product_informations, ...).
-- This rewrites every store's stored references to the old names:
--   ai_intents.tool_name, ai_intents.metadata (tool_names, allowed_tools, tool_sequence),
--   ai_procedure_steps.tool_name and args_map, and {{tool.<name>.field}} placeholders in
--   training replies. An intent whose main tool was removed keeps working without a tool.
CREATE TEMP TABLE m015_renames (old_name TEXT PRIMARY KEY, new_name TEXT) ON COMMIT DROP;
INSERT INTO m015_renames (old_name, new_name) VALUES
  ('report.water_profiles.summary', NULL),
  ('water.order.cancel.check', 'order_cancel_check'),
  ('report.dashboard.summary', 'sales_summary'),
  ('report.customers.summary', NULL),
  ('report.payments.summary', NULL),
  ('water.profile.summary', 'recurring_deliveries'),
  ('customer.address.save', NULL),
  ('report.orders.summary', NULL),
  ('water_profile.update', NULL),
  ('jug_movement.history', NULL),
  ('water.products.list', 'product_informations'),
  ('water.next_delivery', 'next_delivery'),
  ('order.update_status', NULL),
  ('subscription.create', NULL),
  ('subscription.status', NULL),
  ('water.order.status', 'order_status'),
  ('water.order.create', 'order_create'),
  ('water.order.cancel', 'order_cancel'),
  ('inventory.snapshot', 'inventory_levels'),
  ('water.order.update', NULL),
  ('water.orders.stats', NULL),
  ('subscription.terms', NULL),
  ('water.orders.list', 'order_history'),
  ('water.order.quote', 'order_quote'),
  ('water.profile.get', 'recurring_deliveries'),
  ('water_profile.get', 'recurring_deliveries'),
  ('subscription.stop', NULL),
  ('customer.profile', 'customer_profile'),
  ('container.status', 'container_balance'),
  ('inventory.adjust', NULL),
  ('product.inquiry', 'product_informations'),
  ('customer.search', 'customers_lists'),
  ('customer.create', 'customer_create'),
  ('account.summary', 'customer_account'),
  ('payment.history', 'customer_statement'),
  ('water.inventory', 'inventory_levels'),
  ('customer.update', NULL),
  ('referral.create', NULL),
  ('pos.store.info', 'store_information'),
  ('payment.record', 'payment_record'),
  ('order.history', 'order_history'),
  ('galoan.status', 'container_balance'),
  ('referral.list', NULL),
  ('order.create', 'order_create')
;

-- Main tool of an intent.
UPDATE ai_intents i
   SET tool_name = r.new_name,
       requires_tool = CASE WHEN r.new_name IS NULL THEN FALSE ELSE i.requires_tool END,
       tool_payload_map = CASE WHEN r.new_name IS NULL THEN '{}'::jsonb ELSE i.tool_payload_map END
  FROM m015_renames r
 WHERE i.tool_name = r.old_name;

-- The order tools take the product words as "item" (was "size").
UPDATE ai_intents
   SET tool_payload_map = (tool_payload_map - 'size') || jsonb_build_object('item', tool_payload_map->'size')
 WHERE tool_name IN ('order_create', 'order_quote') AND tool_payload_map ? 'size' AND NOT tool_payload_map ? 'item';

-- Tool names inside intent metadata, as whole JSON strings (longest names first).
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN SELECT old_name, new_name FROM m015_renames ORDER BY length(old_name) DESC LOOP
    UPDATE ai_intents
       SET metadata = replace(metadata::text, to_jsonb(r.old_name)::text, to_jsonb(COALESCE(r.new_name, 'removed:' || r.old_name))::text)::jsonb
     WHERE metadata::text LIKE '%' || to_jsonb(r.old_name)::text || '%';
    UPDATE ai_procedure_steps
       SET tool_name = r.new_name
     WHERE tool_name = r.old_name;
    IF r.new_name IS NOT NULL THEN
      UPDATE ai_procedure_steps
         SET args_map = replace(args_map::text, '{{tool.' || r.old_name || '.', '{{tool.' || r.new_name || '.')::jsonb
       WHERE args_map::text LIKE '%{{tool.' || r.old_name || '.%';
      UPDATE ai_training
         SET response_text = replace(response_text, '{{tool.' || r.old_name || '.', '{{tool.' || r.new_name || '.')
       WHERE response_text LIKE '%{{tool.' || r.old_name || '.%';
    END IF;
  END LOOP;
END $$;
