-- ============================================================
-- Migración 008 — Modo de cobro por cuota fija
-- Agrega configuración de ciudadelas privadas y snapshots mensuales
-- de cuotas por propietario.
-- ============================================================

ALTER TABLE condo_config
  ADD COLUMN IF NOT EXISTS billing_mode VARCHAR(30) NOT NULL DEFAULT 'EXPENSE_PERCENTAGE'
    CHECK (billing_mode IN ('EXPENSE_PERCENTAGE','FIXED_FEE'));

ALTER TABLE condo_config
  ADD COLUMN IF NOT EXISTS default_fixed_fee NUMERIC(10,2) NOT NULL DEFAULT 0;

ALTER TABLE condo_owners
  ADD COLUMN IF NOT EXISTS fixed_fee_override NUMERIC(10,2);

ALTER TABLE condo_owners
  ADD COLUMN IF NOT EXISTS fixed_fee_notes TEXT;

ALTER TABLE condo_expense_periods
  ADD COLUMN IF NOT EXISTS billing_mode VARCHAR(30) NOT NULL DEFAULT 'EXPENSE_PERCENTAGE'
    CHECK (billing_mode IN ('EXPENSE_PERCENTAGE','FIXED_FEE'));

ALTER TABLE condo_expense_periods
  ADD COLUMN IF NOT EXISTS default_fixed_fee NUMERIC(10,2) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS condo_period_fixed_fees (
  id          VARCHAR(36)   NOT NULL PRIMARY KEY,
  period_id   VARCHAR(36)   NOT NULL REFERENCES condo_expense_periods(id) ON DELETE CASCADE,
  owner_id    VARCHAR(36)   NOT NULL REFERENCES condo_owners(id) ON DELETE CASCADE,
  amount      NUMERIC(10,2) NOT NULL CHECK (amount >= 0),
  source      VARCHAR(20)   NOT NULL DEFAULT 'DEFAULT'
                CHECK (source IN ('DEFAULT','OWNER_OVERRIDE','PERIOD_OVERRIDE')),
  notes       TEXT,
  created_by  VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by  VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (period_id, owner_id)
);

CREATE INDEX IF NOT EXISTS idx_condo_period_fixed_fees_period ON condo_period_fixed_fees(period_id);
CREATE INDEX IF NOT EXISTS idx_condo_period_fixed_fees_owner ON condo_period_fixed_fees(owner_id);

DO $$ BEGIN
  CREATE TRIGGER trg_condo_period_fixed_fees_updated_at
    BEFORE UPDATE ON condo_period_fixed_fees FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
