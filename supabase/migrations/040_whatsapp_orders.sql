-- ============================================================
-- 040_whatsapp_orders.sql
--
-- Food ordering through WhatsApp, sent on to the BellPepper POS.
--
-- The bot shows the menu as WhatsApp lists and buttons (no Meta
-- catalog). Categories, items, outlet prices, modifiers, loyalty
-- balance and totals are read from the POS API every time, so no
-- menu or points are stored here.
--
-- whatsapp_orders — one row per order conversation, holding the
-- step the bot is on:
--   choosing_shop -> browsing -> choosing_options -> choosing_type
--   -> awaiting_details -> choosing_points -> awaiting_confirmation
--   -> awaiting_payment -> paid -> sent_to_pos
--   (or payment_expired / cancelled / failed)
-- The order reaches the POS only after payment.
-- Only one open order per conversation at a time.
-- ============================================================

CREATE TABLE IF NOT EXISTS whatsapp_orders (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  conversation_id   uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  contact_id        uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,

  status            text NOT NULL DEFAULT 'choosing_shop' CHECK (status IN (
                      'choosing_shop', 'browsing', 'choosing_options',
                      'choosing_type', 'awaiting_details', 'choosing_points',
                      'awaiting_confirmation', 'awaiting_payment', 'paid',
                      'sent_to_pos', 'payment_expired', 'cancelled', 'failed'
                    )),

  outlet_id         text,          -- POS outlet uuid the customer picked

  -- Where the customer is in the menu, e.g.
  -- { "category_id": "...", "page": 2, "item_id": "...", "quantity": 1 }
  step_context      jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Questions still to ask for the item being added (sauce, size, combo slot).
  pending_choices   jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- The cart: [{ menu_item_id, name, quantity, options: [...] }].
  lines             jsonb NOT NULL DEFAULT '[]'::jsonb,

  order_type        text CHECK (order_type IN ('collection', 'delivery')),
  customer_name     text,
  delivery_address  text,
  note              text,

  -- Amounts all come from the POS; the CRM only shows them.
  subtotal          numeric(10,2),
  delivery_charge   numeric(10,2) NOT NULL DEFAULT 0,
  redeemed_points   integer NOT NULL DEFAULT 0 CHECK (redeemed_points >= 0), -- 0 = customer said no
  points_discount   numeric(10,2) NOT NULL DEFAULT 0,
  total             numeric(10,2), -- amount the customer pays
  currency          text NOT NULL DEFAULT 'EUR',

  payment_link_url  text,
  payment_expires_at timestamptz,
  paid_at           timestamptz,

  pos_order_id      text,          -- orders.id in the POS once created
  pos_error         text,          -- last error from the POS, if any

  confirmed_at      timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS whatsapp_orders_account_idx
  ON whatsapp_orders (account_id, created_at DESC);

-- One open order per conversation.
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_orders_one_open_per_conversation
  ON whatsapp_orders (conversation_id)
  WHERE status NOT IN ('sent_to_pos', 'payment_expired', 'cancelled', 'failed');

DROP TRIGGER IF EXISTS set_updated_at ON whatsapp_orders;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON whatsapp_orders
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- RLS: members see their account's orders; agents can update
-- (for example cancel). The webhook inserts with the service role.
ALTER TABLE whatsapp_orders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS whatsapp_orders_select ON whatsapp_orders;
CREATE POLICY whatsapp_orders_select ON whatsapp_orders FOR SELECT
  USING (is_account_member(account_id));

DROP POLICY IF EXISTS whatsapp_orders_update ON whatsapp_orders;
CREATE POLICY whatsapp_orders_update ON whatsapp_orders FOR UPDATE
  USING (is_account_member(account_id, 'agent'));
