-- Phase 5: Order changes, full cancellation (via approval + cashier confirm), and audit notes

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;

ALTER TABLE orders
  DROP CONSTRAINT IF EXISTS orders_status_check;

ALTER TABLE orders
  ADD CONSTRAINT orders_status_check
  CHECK (status IN ('pending_payment', 'in_progress', 'ready', 'delivered', 'cancelled'));

ALTER TABLE order_changes
  ADD COLUMN IF NOT EXISTS review_note TEXT,
  ADD COLUMN IF NOT EXISTS confirm_note TEXT;

-- Guarantee at most one active change request per order at any time
CREATE UNIQUE INDEX IF NOT EXISTS order_changes_one_active_per_order_uidx
  ON order_changes (order_id)
  WHERE status IN ('pending_approval', 'approved');
