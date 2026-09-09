-- Optimización fase 2 APROVIC: carga de mora/pagos por lotes.

CREATE INDEX IF NOT EXISTS idx_condo_owners_active_unit_number
  ON condo_owners(unit_number)
  WHERE is_active = TRUE;

CREATE INDEX IF NOT EXISTS idx_condo_expense_periods_aprovic_import
  ON condo_expense_periods(year ASC, month ASC, period_type ASC, period_concept ASC)
  WHERE billing_mode = 'FIXED_FEE'
    AND default_fixed_fee > 0
    AND notes LIKE 'Importación APROVIC%';

CREATE INDEX IF NOT EXISTS idx_aliquot_payments_period_owner_paid_status
  ON aliquot_payments(period_id, owner_id, paid_amount, status);

CREATE INDEX IF NOT EXISTS idx_aliquot_payment_transactions_import_id
  ON aliquot_payment_transactions(id)
  WHERE source_type = 'IMPORT';

CREATE INDEX IF NOT EXISTS idx_aliquot_payment_records_aprovic_import
  ON aliquot_payment_records(period_id, owner_id, transaction_id)
  WHERE notes LIKE 'Importación APROVIC pendientes%';
