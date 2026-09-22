-- Aplicaciones explícitas de saldo a favor para cuotas de convenios.
CREATE TABLE IF NOT EXISTS condo_payment_agreement_balance_applications (
  id VARCHAR(36) PRIMARY KEY,
  agreement_id VARCHAR(36) NOT NULL REFERENCES condo_payment_agreements(id) ON DELETE RESTRICT,
  installment_id VARCHAR(36) NOT NULL REFERENCES condo_payment_agreement_installments(id) ON DELETE RESTRICT,
  balance_id VARCHAR(36) NOT NULL REFERENCES condo_owner_balances(id) ON DELETE RESTRICT,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  applied_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_agreement_balance_applications_agreement
  ON condo_payment_agreement_balance_applications(agreement_id, applied_at DESC);
CREATE INDEX IF NOT EXISTS idx_agreement_balance_applications_installment
  ON condo_payment_agreement_balance_applications(installment_id);
CREATE INDEX IF NOT EXISTS idx_agreement_balance_applications_balance
  ON condo_payment_agreement_balance_applications(balance_id);
