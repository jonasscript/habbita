-- Saldos a favor originados por pagos que exceden las obligaciones vigentes.
-- Cada crédito conserva su transacción de origen y las aplicaciones posteriores
-- a alícuotas para que el saldo sea completamente auditable.

CREATE TABLE IF NOT EXISTS condo_owner_balances (
  id                    VARCHAR(36)   PRIMARY KEY,
  owner_id              VARCHAR(36)   NOT NULL REFERENCES condo_owners(id) ON DELETE RESTRICT,
  source_transaction_id VARCHAR(36)   NOT NULL UNIQUE REFERENCES aliquot_payment_transactions(id) ON DELETE RESTRICT,
  original_amount       NUMERIC(12,2) NOT NULL CHECK (original_amount > 0),
  available_amount      NUMERIC(12,2) NOT NULL CHECK (available_amount >= 0 AND available_amount <= original_amount),
  status                VARCHAR(20)   NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CONSUMED','REVERSED')),
  created_by            VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by            VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS condo_owner_balance_applications (
  id                    VARCHAR(36)   PRIMARY KEY,
  balance_id            VARCHAR(36)   NOT NULL REFERENCES condo_owner_balances(id) ON DELETE RESTRICT,
  payment_id            VARCHAR(36)   NOT NULL REFERENCES aliquot_payments(id) ON DELETE RESTRICT,
  period_id             VARCHAR(36)   NOT NULL REFERENCES condo_expense_periods(id) ON DELETE RESTRICT,
  payment_record_id     VARCHAR(36)   UNIQUE REFERENCES aliquot_payment_records(id) ON DELETE SET NULL,
  amount                NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  applied_by            VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  applied_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  created_at            TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_condo_owner_balances_available
  ON condo_owner_balances(owner_id, status, created_at)
  WHERE available_amount > 0;
CREATE INDEX IF NOT EXISTS idx_condo_owner_balance_applications_balance
  ON condo_owner_balance_applications(balance_id, applied_at DESC);
CREATE INDEX IF NOT EXISTS idx_condo_owner_balance_applications_payment
  ON condo_owner_balance_applications(payment_id, applied_at DESC);

ALTER TABLE aliquot_payment_records
  DROP CONSTRAINT IF EXISTS aliquot_payment_records_source_type_check;
ALTER TABLE aliquot_payment_records
  ADD CONSTRAINT aliquot_payment_records_source_type_check
  CHECK (source_type IN ('MANUAL','OCR','PROOF','BANK_MOVEMENT','OWNER_REQUEST','DIRECT_MORA','IMPORT','BALANCE'));

DO $$ BEGIN
  CREATE TRIGGER trg_condo_owner_balances_updated_at
    BEFORE UPDATE ON condo_owner_balances FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
