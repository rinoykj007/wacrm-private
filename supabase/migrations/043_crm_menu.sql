-- ============================================================
-- 043_crm_menu.sql — CRM-stored menu (fallback / test mode)
--
-- An outlet normally takes its menu, prices and payment from the POS.
-- With menu_mode = 'crm' the outlet instead uses a menu stored here
-- (crm_menu, same shape as the POS menu) and orders finish as
-- 'placed' ("pay on collection") for staff to handle, with no POS
-- call and no online payment.
--
--   pos_outlets.menu_mode   'pos' (default) | 'crm'
--   pos_outlets.crm_menu    jsonb, the menu for crm mode
--   pos_outlets.api_url / webhook_secret_encrypted  now nullable:
--     a crm-mode outlet has no POS to talk to.
--   whatsapp_orders.status  gains 'placed'
--
-- Idempotent — safe to run more than once.
-- ============================================================

ALTER TABLE pos_outlets
  ADD COLUMN IF NOT EXISTS menu_mode text NOT NULL DEFAULT 'pos'
    CHECK (menu_mode IN ('pos', 'crm'));

ALTER TABLE pos_outlets
  ADD COLUMN IF NOT EXISTS crm_menu jsonb;

ALTER TABLE pos_outlets ALTER COLUMN api_url DROP NOT NULL;
ALTER TABLE pos_outlets ALTER COLUMN webhook_secret_encrypted DROP NOT NULL;

ALTER TABLE whatsapp_orders
  DROP CONSTRAINT IF EXISTS whatsapp_orders_status_check;
ALTER TABLE whatsapp_orders
  ADD CONSTRAINT whatsapp_orders_status_check CHECK (status IN (
    'choosing_shop', 'browsing', 'choosing_options',
    'choosing_type', 'awaiting_details', 'choosing_points',
    'awaiting_confirmation', 'awaiting_payment', 'paid',
    'sent_to_pos', 'payment_expired', 'cancelled', 'failed',
    'placed'
  ));

-- A placed order is finished: it must not block the next order.
DROP INDEX IF EXISTS whatsapp_orders_one_open_per_conversation;
CREATE UNIQUE INDEX whatsapp_orders_one_open_per_conversation
  ON whatsapp_orders (conversation_id)
  WHERE status NOT IN ('sent_to_pos', 'payment_expired', 'cancelled', 'failed', 'placed');
