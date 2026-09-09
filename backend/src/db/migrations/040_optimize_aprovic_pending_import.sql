-- Optimiza la limpieza idempotente de comprobantes históricos por período y propietario
-- durante la importación APROVIC de alícuotas pendientes.

CREATE INDEX IF NOT EXISTS idx_aliquot_payment_records_period_owner
  ON aliquot_payment_records(period_id, owner_id);
