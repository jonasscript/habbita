-- Trazabilidad FIFO del abono inicial contra los períodos vencidos incluidos
-- en el convenio. Es una distribución informativa: el convenio conserva la
-- liquidación financiera de esas obligaciones.

CREATE TABLE IF NOT EXISTS condo_payment_agreement_initial_payment_allocations (
  id VARCHAR(36) PRIMARY KEY,
  initial_payment_transaction_id VARCHAR(36) NOT NULL REFERENCES condo_payment_agreement_initial_payment_transactions(id) ON DELETE RESTRICT,
  payment_id VARCHAR(36) NOT NULL REFERENCES aliquot_payments(id) ON DELETE RESTRICT,
  period_id VARCHAR(36) NOT NULL REFERENCES condo_expense_periods(id) ON DELETE RESTRICT,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(initial_payment_transaction_id, payment_id)
);

CREATE INDEX IF NOT EXISTS idx_agreement_initial_payment_allocation_transaction
  ON condo_payment_agreement_initial_payment_allocations(initial_payment_transaction_id);
CREATE INDEX IF NOT EXISTS idx_agreement_initial_payment_allocation_period
  ON condo_payment_agreement_initial_payment_allocations(period_id);
