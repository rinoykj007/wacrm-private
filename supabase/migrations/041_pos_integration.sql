-- ============================================================
-- 041_pos_integration.sql — BellPepper POS connection
--
-- Adds what the CRM needs to talk to the POS API (see
-- src/lib/pos/*) on top of 040_whatsapp_orders.sql:
--
--   pos_outlets — one row per POS outlet linked to an account:
--     outlet id, POS API base URL and the per-outlet shared secret
--     (stored encrypted with ENCRYPTION_KEY, same as the WhatsApp
--     access token). The secret signs requests in both directions.
--
--   pos_events — one row per POS event received, keyed by the
--     event `id` the POS sends. The unique key is how the receiver
--     ignores a redelivered event.
--
--   whatsapp_orders — two extra columns holding the POS order number
--     and the latest kitchen status (preparing / ready / ...).
--
-- RLS
--   pos_outlets: admins manage it. The encrypted secret is never
--     returned to the browser by the app, but RLS limits reads to
--     admin+ as defence in depth.
--   pos_events: RLS on with no policies, so only the service role
--     (the /api/pos/events receiver) can touch it.
--
-- Idempotent — safe to run more than once.
-- ============================================================

CREATE TABLE IF NOT EXISTS pos_outlets (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id                uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  outlet_id                 text NOT NULL,   -- POS outlet uuid
  name                      text NOT NULL,   -- label shown in the CRM
  api_url                   text NOT NULL,   -- POS API base URL, ending in /api
  webhook_secret_encrypted  text NOT NULL,   -- per-outlet HMAC secret (GCM)
  enabled                   boolean NOT NULL DEFAULT true,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now()
);

-- An incoming event names the outlet only, so the outlet id must be
-- unique across the whole table to resolve exactly one secret.
CREATE UNIQUE INDEX IF NOT EXISTS pos_outlets_outlet_id_key
  ON pos_outlets (outlet_id);

CREATE INDEX IF NOT EXISTS pos_outlets_account_idx
  ON pos_outlets (account_id);

DROP TRIGGER IF EXISTS set_updated_at ON pos_outlets;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON pos_outlets
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

ALTER TABLE pos_outlets ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pos_outlets_select ON pos_outlets;
CREATE POLICY pos_outlets_select ON pos_outlets FOR SELECT
  USING (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS pos_outlets_insert ON pos_outlets;
CREATE POLICY pos_outlets_insert ON pos_outlets FOR INSERT
  WITH CHECK (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS pos_outlets_update ON pos_outlets;
CREATE POLICY pos_outlets_update ON pos_outlets FOR UPDATE
  USING (is_account_member(account_id, 'admin'));

DROP POLICY IF EXISTS pos_outlets_delete ON pos_outlets;
CREATE POLICY pos_outlets_delete ON pos_outlets FOR DELETE
  USING (is_account_member(account_id, 'admin'));

-- ------------------------------------------------------------
-- Received POS events (replay protection)
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS pos_events (
  id           text PRIMARY KEY,             -- event id from the POS
  account_id   uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  outlet_id    text NOT NULL,
  event        text NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS pos_events_received_at_idx
  ON pos_events (received_at);

ALTER TABLE pos_events ENABLE ROW LEVEL SECURITY;
-- No policies on purpose: service role only.

-- ------------------------------------------------------------
-- POS order details on the order row
-- ------------------------------------------------------------
ALTER TABLE whatsapp_orders
  ADD COLUMN IF NOT EXISTS pos_order_number text,
  ADD COLUMN IF NOT EXISTS pos_status       text;
