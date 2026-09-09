-- Optimiza el listado de períodos de condominio y sus agregados resumidos.

CREATE INDEX IF NOT EXISTS idx_condo_expense_periods_list_order
  ON condo_expense_periods(year DESC, month DESC, period_type ASC);

CREATE INDEX IF NOT EXISTS idx_aliquot_payments_period_status_paid
  ON aliquot_payments(period_id, status, paid_amount);

CREATE INDEX IF NOT EXISTS idx_condo_period_fixed_fees_period_amount
  ON condo_period_fixed_fees(period_id, amount);
