-- Fecha de inicio de operación en Nubbik y procedencia de datos heredados.

ALTER TABLE condo_config
  ADD COLUMN IF NOT EXISTS operation_start_date DATE;

ALTER TABLE condo_expense_periods
  ADD COLUMN IF NOT EXISTS data_origin VARCHAR(20) NOT NULL DEFAULT 'NUBBIK';

ALTER TABLE aliquot_payments
  ADD COLUMN IF NOT EXISTS data_origin VARCHAR(20) NOT NULL DEFAULT 'NUBBIK';

ALTER TABLE aliquot_payment_transactions
  ADD COLUMN IF NOT EXISTS data_origin VARCHAR(20) NOT NULL DEFAULT 'NUBBIK';

ALTER TABLE aliquot_payment_records
  ADD COLUMN IF NOT EXISTS data_origin VARCHAR(20) NOT NULL DEFAULT 'NUBBIK';

ALTER TABLE mora_payment_records
  ADD COLUMN IF NOT EXISTS data_origin VARCHAR(20) NOT NULL DEFAULT 'NUBBIK';

DO $$ BEGIN
  ALTER TABLE condo_expense_periods
    ADD CONSTRAINT condo_expense_periods_data_origin_check
    CHECK (data_origin IN ('LEGACY','NUBBIK'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE aliquot_payments
    ADD CONSTRAINT aliquot_payments_data_origin_check
    CHECK (data_origin IN ('LEGACY','NUBBIK'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE aliquot_payment_transactions
    ADD CONSTRAINT aliquot_payment_transactions_data_origin_check
    CHECK (data_origin IN ('LEGACY','NUBBIK'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE aliquot_payment_records
    ADD CONSTRAINT aliquot_payment_records_data_origin_check
    CHECK (data_origin IN ('LEGACY','NUBBIK'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE mora_payment_records
    ADD CONSTRAINT mora_payment_records_data_origin_check
    CHECK (data_origin IN ('LEGACY','NUBBIK'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_condo_expense_periods_data_origin
  ON condo_expense_periods(data_origin);
CREATE INDEX IF NOT EXISTS idx_aliquot_payments_data_origin
  ON aliquot_payments(data_origin);
CREATE INDEX IF NOT EXISTS idx_aliquot_payment_transactions_data_origin
  ON aliquot_payment_transactions(data_origin);
CREATE INDEX IF NOT EXISTS idx_aliquot_payment_records_data_origin
  ON aliquot_payment_records(data_origin);
CREATE INDEX IF NOT EXISTS idx_mora_payment_records_data_origin
  ON mora_payment_records(data_origin);

WITH cfg AS (
  SELECT operation_start_date FROM condo_config LIMIT 1
)
UPDATE condo_expense_periods cep
SET data_origin = CASE
  WHEN cfg.operation_start_date IS NOT NULL
   AND MAKE_DATE(cep.year::int, cep.month::int, 1) < cfg.operation_start_date
    THEN 'LEGACY'
  ELSE 'NUBBIK'
END
FROM cfg;

UPDATE aliquot_payments ap
SET data_origin = cep.data_origin
FROM condo_expense_periods cep
WHERE cep.id = ap.period_id;

WITH cfg AS (
  SELECT operation_start_date FROM condo_config LIMIT 1
)
UPDATE aliquot_payment_transactions tx
SET data_origin = CASE
  WHEN cfg.operation_start_date IS NOT NULL AND tx.payment_date < cfg.operation_start_date
    THEN 'LEGACY'
  ELSE 'NUBBIK'
END
FROM cfg;

WITH cfg AS (
  SELECT operation_start_date FROM condo_config LIMIT 1
)
UPDATE aliquot_payment_records pr
SET data_origin = CASE
  WHEN cfg.operation_start_date IS NOT NULL AND pr.payment_date < cfg.operation_start_date
    THEN 'LEGACY'
  ELSE 'NUBBIK'
END
FROM cfg;

WITH cfg AS (
  SELECT operation_start_date FROM condo_config LIMIT 1
)
UPDATE mora_payment_records mr
SET data_origin = CASE
  WHEN cfg.operation_start_date IS NOT NULL AND mr.payment_date < cfg.operation_start_date
    THEN 'LEGACY'
  ELSE 'NUBBIK'
END
FROM cfg;
