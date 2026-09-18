-- Abono inicial de convenios financiado exclusivamente con saldo a favor.

ALTER TABLE condo_payment_agreements
  ADD COLUMN IF NOT EXISTS original_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS initial_payment_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (initial_payment_amount >= 0);

UPDATE condo_payment_agreements
SET original_amount = total_amount
WHERE original_amount = 0;

CREATE TABLE IF NOT EXISTS condo_payment_agreement_initial_balance_applications (
  id           VARCHAR(36)   PRIMARY KEY,
  agreement_id VARCHAR(36)   NOT NULL REFERENCES condo_payment_agreements(id) ON DELETE RESTRICT,
  balance_id   VARCHAR(36)   NOT NULL REFERENCES condo_owner_balances(id) ON DELETE RESTRICT,
  amount       NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  applied_by   VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  applied_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE(agreement_id, balance_id)
);

CREATE INDEX IF NOT EXISTS idx_agreement_initial_balance_agreement
  ON condo_payment_agreement_initial_balance_applications(agreement_id);
CREATE INDEX IF NOT EXISTS idx_agreement_initial_balance_balance
  ON condo_payment_agreement_initial_balance_applications(balance_id);
