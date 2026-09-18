-- El abono inicial de un convenio es un pago real, independiente de saldo a favor.

ALTER TABLE aliquot_payment_transactions
  DROP CONSTRAINT IF EXISTS aliquot_payment_transactions_source_type_check;
ALTER TABLE aliquot_payment_transactions
  ADD CONSTRAINT aliquot_payment_transactions_source_type_check
  CHECK (source_type IN ('MANUAL','OCR','PROOF','BANK_MOVEMENT','OWNER_REQUEST','DIRECT_MORA','IMPORT','AGREEMENT_INITIAL'));

CREATE TABLE IF NOT EXISTS condo_payment_agreement_initial_payment_transactions (
  id VARCHAR(36) PRIMARY KEY,
  agreement_id VARCHAR(36) NOT NULL UNIQUE REFERENCES condo_payment_agreements(id) ON DELETE RESTRICT,
  transaction_id VARCHAR(36) NOT NULL UNIQUE REFERENCES aliquot_payment_transactions(id) ON DELETE RESTRICT,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  payment_date DATE NOT NULL,
  created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agreement_initial_payment_transaction
  ON condo_payment_agreement_initial_payment_transactions(transaction_id);
