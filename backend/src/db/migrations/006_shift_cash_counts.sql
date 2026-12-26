-- Feature 1: Closing cash count
-- Cashier submits the physically counted cash at end of shift.
-- Expected amount is computed server-side from payments and never sent to the
-- client before submission, so the cashier can't simply copy it.
-- One submission per cashier per business date is enforced by the unique index.

CREATE TABLE IF NOT EXISTS shift_cash_counts (
  id             SERIAL PRIMARY KEY,
  cashier_id     INTEGER NOT NULL REFERENCES users(id),
  business_date  DATE    NOT NULL,
  counted_amount NUMERIC(10, 2) NOT NULL CHECK (counted_amount >= 0),
  expected_amount NUMERIC(10, 2) NOT NULL,
  difference     NUMERIC(10, 2) NOT NULL,  -- counted - expected (positive = over, negative = short)
  note           TEXT,
  submitted_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One count per cashier per day — prevents resubmission
CREATE UNIQUE INDEX IF NOT EXISTS shift_cash_counts_cashier_date_uidx
  ON shift_cash_counts (cashier_id, business_date);

CREATE INDEX IF NOT EXISTS shift_cash_counts_date_idx
  ON shift_cash_counts (business_date);
