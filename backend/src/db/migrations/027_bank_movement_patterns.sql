-- ============================================================
-- Migración 027 — Patrones de movimientos bancarios
-- Aprende señales de movimientos confirmados para sugerir pagos futuros.
-- ============================================================

ALTER TABLE aliquot_payment_records
  DROP CONSTRAINT IF EXISTS aliquot_payment_records_source_type_check;

ALTER TABLE aliquot_payment_records
  ADD CONSTRAINT aliquot_payment_records_source_type_check
  CHECK (source_type IN ('MANUAL','OCR','PROOF','BANK_MOVEMENT'));

ALTER TABLE aliquot_payment_records
  ADD COLUMN IF NOT EXISTS source_reference VARCHAR(120);

CREATE INDEX IF NOT EXISTS idx_aliquot_payment_records_bank_reference
  ON aliquot_payment_records(period_id, source_reference)
  WHERE source_type = 'BANK_MOVEMENT' AND source_reference IS NOT NULL;

CREATE TABLE IF NOT EXISTS condo_bank_movement_patterns (
  id                VARCHAR(36)   NOT NULL PRIMARY KEY,
  owner_id          VARCHAR(36)   NOT NULL REFERENCES condo_owners(id) ON DELETE CASCADE,
  period_id         VARCHAR(36)   REFERENCES condo_expense_periods(id) ON DELETE SET NULL,
  column_name       VARCHAR(80)   NOT NULL,
  normalized_value  TEXT          NOT NULL,
  sample_value      TEXT,
  weight            NUMERIC(6,2)  NOT NULL DEFAULT 1,
  match_count       INTEGER       NOT NULL DEFAULT 1,
  last_matched_at   TIMESTAMPTZ,
  created_by        VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by        VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (owner_id, column_name, normalized_value)
);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_condo_bank_movement_patterns_value
    ON condo_bank_movement_patterns(normalized_value);
  CREATE INDEX IF NOT EXISTS idx_condo_bank_movement_patterns_owner
    ON condo_bank_movement_patterns(owner_id);
  CREATE INDEX IF NOT EXISTS idx_condo_bank_movement_patterns_column_value
    ON condo_bank_movement_patterns(column_name, normalized_value);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_condo_bank_movement_patterns_updated_at
    BEFORE UPDATE ON condo_bank_movement_patterns FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;
