-- Pagos anuales con descuento: distingue una regularización histórica de un
-- registro heredado por fecha de origen.
ALTER TABLE aliquot_payments
  ADD COLUMN IF NOT EXISTS is_historical BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE aliquot_payment_transactions
  ADD COLUMN IF NOT EXISTS is_historical BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE aliquot_payment_records
  ADD COLUMN IF NOT EXISTS is_historical BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_aliquot_payments_historical
  ON aliquot_payments(owner_id, is_historical)
  WHERE is_historical = TRUE;
