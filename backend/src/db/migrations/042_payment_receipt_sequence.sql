-- Secuencial global de comprobantes para pagos nuevos.
-- Los comprobantes históricos conservan su información y no se renumeran.

CREATE SEQUENCE IF NOT EXISTS condo_payment_receipt_number_seq START WITH 1;

ALTER TABLE aliquot_payment_transactions
  ADD COLUMN IF NOT EXISTS receipt_number BIGINT;

ALTER TABLE aliquot_payment_transactions
  ALTER COLUMN receipt_number SET DEFAULT nextval('condo_payment_receipt_number_seq');

CREATE UNIQUE INDEX IF NOT EXISTS uq_aliquot_payment_transactions_receipt_number
  ON aliquot_payment_transactions(receipt_number)
  WHERE receipt_number IS NOT NULL;
