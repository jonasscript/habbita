-- ============================================================
-- Migracion 025 - Alicuotas extraordinarias
-- Permite crear una alicuota normal y una extraordinaria para
-- el mismo mes/anio, conservando el flujo de pagos existente.
-- ============================================================

ALTER TABLE condo_expense_periods
  ADD COLUMN IF NOT EXISTS period_type VARCHAR(20) NOT NULL DEFAULT 'REGULAR'
    CHECK (period_type IN ('REGULAR','EXTRAORDINARY'));

ALTER TABLE condo_expense_periods
  ADD COLUMN IF NOT EXISTS period_concept VARCHAR(200) NOT NULL DEFAULT 'Gastos Comunes (Alicuota Ordinaria)';

ALTER TABLE condo_expense_periods
  DROP CONSTRAINT IF EXISTS condo_expense_periods_month_year_key;

ALTER TABLE condo_expense_periods
  DROP CONSTRAINT IF EXISTS condo_expense_periods_month_year_type_key;

ALTER TABLE condo_expense_periods
  DROP CONSTRAINT IF EXISTS condo_expense_periods_month_year_type_concept_key;

ALTER TABLE condo_expense_periods
  ADD CONSTRAINT condo_expense_periods_month_year_type_concept_key
  UNIQUE (month, year, period_type, period_concept);

CREATE INDEX IF NOT EXISTS idx_condo_expense_periods_type
  ON condo_expense_periods(period_type);
