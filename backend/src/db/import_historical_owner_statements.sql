-- ============================================================
-- HABBITA — IMPORTAR ESTADOS DE CUENTA HISTÓRICOS
-- Propietarios: INM-L3 y RIV-L2
-- Corte: agosto de 2026
-- ============================================================
--
-- La ejecución siempre muestra una vista previa. Por seguridad, por defecto
-- no modifica nada:
--
--   psql -U usuario -d base \
--     -v fecha_pago='2026-09-03' -v confirmar='NO' \
--     -f backend/src/db/import_historical_owner_statements.sql
--
-- Para confirmar la importación:
--
--   psql -U usuario -d base \
--     -v fecha_pago='2026-09-03' -v confirmar='SI' \
--     -f backend/src/db/import_historical_owner_statements.sql
--
-- fecha_pago es la fecha común que se asigna a la transacción importada y a
-- sus registros de aplicación. Se usa por defecto la fecha de impresión de
-- los PDF (03/09/2026), pero puede cambiarse al ejecutar el script.
--
-- Criterio de importación:
--   * INM-L3: desde febrero de 2015 (primer período que aparece en el PDF).
--   * RIV-L2: desde agosto de 2024.
--   * Se importan únicamente alícuotas ordinarias mensuales.
--   * En INM-L3 se respetan los montos de convenio: febrero/2015 a julio/2017
--     se registran a 300.00 y agosto/2017 a 60.00.
--   * Se excluyen tags, devoluciones, notas de crédito, anulaciones, cruces
--     de cuenta y valores negativos: no son períodos ordinarios.
--   * Cada período queda CLOSED y cada pago queda PAID + is_historical=TRUE.
--   * Se crea una única transacción IMPORT por propietario, con un registro
--     de aplicación por cada período.
--
-- Requiere las columnas is_historical agregadas por la migración 054.
-- ============================================================

\set ON_ERROR_STOP on

\if :{?fecha_pago}
\else
  \set fecha_pago '2026-09-03'
\endif

\if :{?confirmar}
\else
  \set confirmar 'NO'
\endif

BEGIN;

-- ============================================================
-- Datos tomados de INM-L3.PDF y RIV-L2.PDF
-- ============================================================

CREATE TEMP TABLE _historical_statement_rows (
  owner_unit  VARCHAR(50) NOT NULL,
  period_year SMALLINT    NOT NULL,
  period_month SMALLINT   NOT NULL,
  amount      NUMERIC(10,2) NOT NULL CHECK (amount > 0),
  source_note TEXT NOT NULL
) ON COMMIT DROP;

-- INM-L3: convenios de febrero/2015 a agosto/2017.
INSERT INTO _historical_statement_rows (owner_unit, period_year, period_month, amount, source_note)
SELECT
  'INM-L3',
  EXTRACT(YEAR FROM d)::smallint,
  EXTRACT(MONTH FROM d)::smallint,
  CASE WHEN d = DATE '2017-08-01' THEN 60.00 ELSE 300.00 END,
  'INM-L3.PDF — convenio'
FROM generate_series(DATE '2015-02-01', DATE '2017-08-01', INTERVAL '1 month') AS g(d);

-- INM-L3: períodos ordinarios posteriores al convenio.
INSERT INTO _historical_statement_rows (owner_unit, period_year, period_month, amount, source_note)
SELECT
  'INM-L3',
  EXTRACT(YEAR FROM d)::smallint,
  EXTRACT(MONTH FROM d)::smallint,
  CASE WHEN d = DATE '2018-08-01' THEN 503.20 ELSE 1579.24 END,
  'INM-L3.PDF — alícuota ordinaria'
FROM generate_series(DATE '2017-09-01', DATE '2019-10-01', INTERVAL '1 month') AS g(d);

INSERT INTO _historical_statement_rows (owner_unit, period_year, period_month, amount, source_note)
VALUES
  ('INM-L3', 2019, 11, 1579.27, 'INM-L3.PDF — convenio'),
  ('INM-L3', 2019, 12, 1579.24, 'INM-L3.PDF — alícuota ordinaria');

INSERT INTO _historical_statement_rows (owner_unit, period_year, period_month, amount, source_note)
SELECT
  'INM-L3',
  EXTRACT(YEAR FROM d)::smallint,
  EXTRACT(MONTH FROM d)::smallint,
  1579.24,
  'INM-L3.PDF — alícuota ordinaria'
FROM generate_series(DATE '2020-01-01', DATE '2023-10-01', INTERVAL '1 month') AS g(d);

-- INM-L3: valores mensuales que aparecen en las líneas ordinarias del estado.
INSERT INTO _historical_statement_rows (owner_unit, period_year, period_month, amount, source_note)
VALUES
  ('INM-L3', 2023, 11, 1258.40, 'INM-L3.PDF — último cobro ordinario reportado'),
  ('INM-L3', 2023, 12, 1215.74, 'INM-L3.PDF — último cobro ordinario reportado'),
  ('INM-L3', 2024,  1, 1258.40, 'INM-L3.PDF — último cobro ordinario reportado'),
  ('INM-L3', 2024,  2, 1184.36, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2024,  3, 1184.36, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2024,  4, 1184.36, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2024,  5, 1169.58, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2024,  6, 1159.68, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2024,  7, 1135.00, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2024,  8, 1110.32, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2024,  9, 1060.96, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2024, 10, 1060.96, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2024, 11, 1036.28, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2024, 12,  937.56, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2025,  1,  937.56, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2025,  2,  937.56, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2025,  3,  912.88, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2025,  4,  912.88, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2025,  5,  863.52, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2025,  6,  863.52, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2025,  7,  863.52, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2025,  8,  814.16, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2025,  9,  789.48, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2025, 10,  789.48, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2025, 11,  789.48, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2025, 12,  740.12, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2026,  1,  740.12, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2026,  2,  616.72, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2026,  3,  567.36, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2026,  4,  542.68, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2026,  5,  468.64, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2026,  6,  433.96, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2026,  7,  394.60, 'INM-L3.PDF — alícuota ordinaria'),
  ('INM-L3', 2026,  8,  345.24, 'INM-L3.PDF — alícuota ordinaria');

-- RIV-L2: alícuota ordinaria mensual de agosto/2024 a agosto/2026.
-- Los valores adicionales de 80, 60, 10 y 50 del PDF corresponden a tags u
-- otros conceptos y no se convierten en períodos ordinarios.
INSERT INTO _historical_statement_rows (owner_unit, period_year, period_month, amount, source_note)
SELECT
  'RIV-L2',
  EXTRACT(YEAR FROM d)::smallint,
  EXTRACT(MONTH FROM d)::smallint,
  2261.50,
  'RIV-L2.PDF — alícuota ordinaria'
FROM generate_series(DATE '2024-08-01', DATE '2026-08-01', INTERVAL '1 month') AS g(d);

-- ============================================================
-- Validaciones y vista previa
-- ============================================================

SELECT unit_number
FROM condo_owners
WHERE unit_number IN ('INM-L3', 'RIV-L2')
ORDER BY unit_number;

SELECT COUNT(*) = 2 AS propietarios_ok
FROM condo_owners
WHERE unit_number IN ('INM-L3', 'RIV-L2') \gset

\if :propietarios_ok
\else
  \echo 'ERROR: no existen los propietarios INM-L3 y RIV-L2. No se importó nada.'
  ROLLBACK;
  \quit
\endif

SELECT :'fecha_pago'::date IS NOT NULL AS fecha_pago_valida \gset

SELECT
  owner_unit AS propietario,
  COUNT(*) AS periodos,
  MIN(MAKE_DATE(period_year::int, period_month::int, 1)) AS desde,
  MAX(MAKE_DATE(period_year::int, period_month::int, 1)) AS hasta,
  SUM(amount)::numeric(12,2) AS total,
  'se registrará como pagado histórico' AS accion
FROM _historical_statement_rows
GROUP BY owner_unit
ORDER BY owner_unit;

SELECT
  owner_unit AS propietario,
  period_year AS año,
  period_month AS mes,
  amount AS monto,
  source_note AS origen
FROM _historical_statement_rows
ORDER BY owner_unit, period_year, period_month;

SELECT lower(trim(:'confirmar')) IN ('si', 'sí', 'yes', 'true') AS ejecutar \gset

\if :ejecutar

  CREATE TEMP TABLE _historical_owner_ids ON COMMIT DROP AS
  SELECT id AS owner_id, unit_number AS owner_unit
  FROM condo_owners
  WHERE unit_number IN ('INM-L3', 'RIV-L2');

  -- Se crea un período compartido por mes. El monto particular de cada
  -- propietario queda en condo_period_fixed_fees y aliquot_payments.
  INSERT INTO condo_expense_periods (
    id, month, year, period_type, period_concept,
    billing_mode, default_fixed_fee, total_expenses, grand_total,
    status, data_origin, notes, generated_at, closed_at
  )
  SELECT
    md5('historical-statement:period:' || r.period_year || ':' || r.period_month || ':REGULAR'),
    r.period_month,
    r.period_year,
    'REGULAR',
    'Gastos Comunes (Alicuota Ordinaria)',
    'FIXED_FEE',
    0,
    0,
    0,
    'CLOSED'::period_status,
    CASE
      WHEN cfg.operation_start_date IS NOT NULL
       AND MAKE_DATE(r.period_year::int, r.period_month::int, 1) < cfg.operation_start_date
        THEN 'LEGACY'
      ELSE 'NUBBIK'
    END,
    'Importación histórica de INM-L3.PDF / RIV-L2.PDF; corte agosto 2026',
    NOW(),
    NOW()
  FROM (
    SELECT DISTINCT period_year, period_month
    FROM _historical_statement_rows
  ) r
  CROSS JOIN (
    SELECT (SELECT operation_start_date FROM condo_config LIMIT 1) AS operation_start_date
  ) cfg
  ON CONFLICT (month, year, period_type, period_concept) DO UPDATE SET
    status = 'CLOSED'::period_status,
    data_origin = EXCLUDED.data_origin,
    notes = CASE
      WHEN condo_expense_periods.notes IS NULL OR condo_expense_periods.notes = ''
        THEN EXCLUDED.notes
      WHEN condo_expense_periods.notes LIKE '%INM-L3.PDF / RIV-L2.PDF%'
        THEN condo_expense_periods.notes
      ELSE condo_expense_periods.notes || E'\n' || EXCLUDED.notes
    END,
    generated_at = COALESCE(condo_expense_periods.generated_at, EXCLUDED.generated_at),
    closed_at = COALESCE(condo_expense_periods.closed_at, EXCLUDED.closed_at);

  CREATE TEMP TABLE _historical_period_rows ON COMMIT DROP AS
  SELECT
    r.owner_unit,
    oi.owner_id,
    r.period_year,
    r.period_month,
    r.amount,
    r.source_note,
    cep.id AS period_id,
    cep.data_origin
  FROM _historical_statement_rows r
  JOIN _historical_owner_ids oi ON oi.owner_unit = r.owner_unit
  JOIN condo_expense_periods cep
    ON cep.month = r.period_month
   AND cep.year = r.period_year
   AND cep.period_type = 'REGULAR'
   AND cep.period_concept = 'Gastos Comunes (Alicuota Ordinaria)';

  -- Snapshot del monto específico del propietario para cada período.
  INSERT INTO condo_period_fixed_fees (
    id, period_id, owner_id, amount, source, notes
  )
  SELECT
    md5('historical-statement:fixed-fee:' || period_id || ':' || owner_id),
    period_id,
    owner_id,
    amount,
    'OWNER_OVERRIDE',
    source_note
  FROM _historical_period_rows
  ON CONFLICT (period_id, owner_id) DO UPDATE SET
    amount = EXCLUDED.amount,
    source = 'OWNER_OVERRIDE',
    notes = EXCLUDED.notes,
    updated_at = NOW();

  -- Una obligación pagada por propietario y período.
  INSERT INTO aliquot_payments (
    id, period_id, owner_id, aliquot_amount, mora_at_billing, paid_amount,
    payment_date, status, notes, data_origin, is_historical
  )
  SELECT
    md5('historical-statement:payment:' || owner_id || ':' || period_id),
    period_id,
    owner_id,
    amount,
    0,
    amount,
    :'fecha_pago'::date,
    'PAID'::payment_status,
    source_note || '; pago histórico importado',
    data_origin,
    TRUE
  FROM _historical_period_rows
  ON CONFLICT (period_id, owner_id) DO UPDATE SET
    aliquot_amount = EXCLUDED.aliquot_amount,
    paid_amount = EXCLUDED.paid_amount,
    payment_date = EXCLUDED.payment_date,
    status = 'PAID'::payment_status,
    notes = CASE
      WHEN aliquot_payments.notes IS NULL OR aliquot_payments.notes = ''
        THEN EXCLUDED.notes
      WHEN aliquot_payments.notes LIKE '%pago histórico importado%'
        THEN aliquot_payments.notes
      ELSE aliquot_payments.notes || E'\n' || EXCLUDED.notes
    END,
    data_origin = EXCLUDED.data_origin,
    is_historical = TRUE,
    updated_at = NOW();

  CREATE TEMP TABLE _historical_payment_rows ON COMMIT DROP AS
  SELECT
    h.*,
    ap.id AS payment_id
  FROM _historical_period_rows h
  JOIN aliquot_payments ap
    ON ap.period_id = h.period_id
   AND ap.owner_id = h.owner_id;

  -- Una única transacción cabecera por propietario.
  CREATE TEMP TABLE _historical_transactions ON COMMIT DROP AS
  SELECT
    owner_id,
    owner_unit,
    md5('historical-statement:transaction:' || owner_id || ':2026-08') AS transaction_id,
    SUM(amount)::numeric(10,2) AS total_amount
  FROM _historical_payment_rows
  GROUP BY owner_id, owner_unit;

  INSERT INTO aliquot_payment_transactions (
    id, owner_id, amount, payment_date, payment_method, notes,
    source_type, source_reference, data_origin, is_historical
  )
  SELECT
    transaction_id,
    owner_id,
    total_amount,
    :'fecha_pago'::date,
    'UNKNOWN',
    'Importación histórica consolidada desde estado de cuenta; corte agosto 2026',
    'IMPORT',
    'ESTADO_CUENTA:' || owner_unit || ':2026-08',
    CASE
      WHEN cfg.operation_start_date IS NOT NULL
       AND :'fecha_pago'::date < cfg.operation_start_date
        THEN 'LEGACY'
      ELSE 'NUBBIK'
    END,
    TRUE
  FROM _historical_transactions tx
  CROSS JOIN (
    SELECT (SELECT operation_start_date FROM condo_config LIMIT 1) AS operation_start_date
  ) cfg
  ON CONFLICT (id) DO UPDATE SET
    amount = EXCLUDED.amount,
    payment_date = EXCLUDED.payment_date,
    notes = EXCLUDED.notes,
    source_type = 'IMPORT',
    source_reference = EXCLUDED.source_reference,
    data_origin = EXCLUDED.data_origin,
    is_historical = TRUE,
    updated_at = NOW();

  -- Aplicación de la transacción a cada período.
  INSERT INTO aliquot_payment_records (
    id, transaction_id, payment_id, owner_id, period_id,
    amount, amount_for_period, amount_for_mora, payment_date,
    notes, source_type, source_reference, data_origin, is_historical
  )
  SELECT
    md5('historical-statement:record:' || h.payment_id),
    tx.transaction_id,
    h.payment_id,
    h.owner_id,
    h.period_id,
    h.amount,
    h.amount,
    0,
    :'fecha_pago'::date,
    h.source_note || '; aplicación histórica importada',
    'IMPORT',
    'ESTADO_CUENTA:' || h.owner_unit || ':2026-08',
    h.data_origin,
    TRUE
  FROM _historical_payment_rows h
  JOIN _historical_transactions tx ON tx.owner_id = h.owner_id
  ON CONFLICT (id) DO UPDATE SET
    transaction_id = EXCLUDED.transaction_id,
    payment_id = EXCLUDED.payment_id,
    amount = EXCLUDED.amount,
    amount_for_period = EXCLUDED.amount_for_period,
    amount_for_mora = 0,
    payment_date = EXCLUDED.payment_date,
    notes = EXCLUDED.notes,
    source_type = 'IMPORT',
    source_reference = EXCLUDED.source_reference,
    data_origin = EXCLUDED.data_origin,
    is_historical = TRUE;

  COMMIT;
  \echo 'OK: se importaron los períodos y pagos históricos de INM-L3 y RIV-L2 hasta agosto de 2026.'

\else
  ROLLBACK;
  \echo 'VISTA PREVIA: no se modificó la base. Use -v confirmar=SI para confirmar.'
\endif
