-- Optimiza cierre/reapertura de períodos con muchos propietarios.
CREATE INDEX IF NOT EXISTS idx_aliquot_payments_period_status
  ON aliquot_payments(period_id, status);

CREATE INDEX IF NOT EXISTS idx_aliquot_payments_owner_status
  ON aliquot_payments(owner_id, status);
