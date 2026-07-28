-- ============================================================
-- LIMPIEZA TOTAL DE PERIODOS DE CONDOMINIO
-- Basado en el schema.sql actual.
--
-- Elimina todos los periodos DRAFT, APPROVED y CLOSED junto con
-- toda la data operacional generada para esos periodos:
-- - alicuotas/pagos del periodo
-- - cargos extras
-- - registros historicos de pagos/comprobantes
-- - abonos a mora relacionados
-- - snapshot de gastos
-- - snapshot de cuotas fijas
-- - movimientos de fondos vinculados al periodo
--
-- Conserva:
-- - propietarios
-- - configuracion del condominio
-- - catalogos de gastos/provisiones
-- - gastos administrativos reales
-- - movimientos de fondos no vinculados a un periodo
--
-- ADVERTENCIA:
-- - Esta accion es irreversible.
-- - Reinicia condo_owners.mora_amount a 0 porque ya no existiran
--   periodos que soporten deuda acumulada.
-- - Los archivos cargados en Cloudinary no se eliminan desde SQL.
-- ============================================================

BEGIN;

DROP TABLE IF EXISTS _clear_condo_period_targets;
DROP TABLE IF EXISTS _clear_condo_period_payments;
DROP TABLE IF EXISTS _clear_condo_period_summary;

CREATE TEMP TABLE _clear_condo_period_targets AS
SELECT id
FROM condo_expense_periods;

CREATE TEMP TABLE _clear_condo_period_payments AS
SELECT id
FROM aliquot_payments
WHERE period_id IN (SELECT id FROM _clear_condo_period_targets);

CREATE TEMP TABLE _clear_condo_period_summary (
  condo_expense_periods INTEGER DEFAULT 0,
  aliquot_payments INTEGER DEFAULT 0,
  aliquot_payment_extras INTEGER DEFAULT 0,
  aliquot_payment_records INTEGER DEFAULT 0,
  mora_payment_records INTEGER DEFAULT 0,
  condo_period_expense_items INTEGER DEFAULT 0,
  condo_period_fixed_fees INTEGER DEFAULT 0,
  condo_fund_entries INTEGER DEFAULT 0
);

INSERT INTO _clear_condo_period_summary (
  condo_expense_periods,
  aliquot_payments,
  aliquot_payment_extras,
  aliquot_payment_records,
  mora_payment_records,
  condo_period_expense_items,
  condo_period_fixed_fees,
  condo_fund_entries
)
SELECT
  (SELECT COUNT(*) FROM _clear_condo_period_targets)::integer,
  (SELECT COUNT(*) FROM _clear_condo_period_payments)::integer,
  (
    SELECT COUNT(*)
    FROM aliquot_payment_extras e
    WHERE e.payment_id IN (SELECT id FROM _clear_condo_period_payments)
  )::integer,
  (
    SELECT COUNT(*)
    FROM aliquot_payment_records r
    WHERE r.period_id IN (SELECT id FROM _clear_condo_period_targets)
       OR r.payment_id IN (SELECT id FROM _clear_condo_period_payments)
  )::integer,
  (
    SELECT COUNT(*)
    FROM mora_payment_records r
    WHERE r.aliquot_payment_id IN (SELECT id FROM _clear_condo_period_payments)
       OR r.debt_payment_id IN (SELECT id FROM _clear_condo_period_payments)
       OR r.payment_type = 'DIRECT'
  )::integer,
  (
    SELECT COUNT(*)
    FROM condo_period_expense_items i
    WHERE i.period_id IN (SELECT id FROM _clear_condo_period_targets)
  )::integer,
  (
    SELECT COUNT(*)
    FROM condo_period_fixed_fees f
    WHERE f.period_id IN (SELECT id FROM _clear_condo_period_targets)
  )::integer,
  (
    SELECT COUNT(*)
    FROM condo_fund_entries f
    WHERE f.period_id IN (SELECT id FROM _clear_condo_period_targets)
  )::integer;

-- 1) Tablas historicas sin FK fuerte hacia pagos/periodos.
DELETE FROM mora_payment_records r
WHERE r.aliquot_payment_id IN (SELECT id FROM _clear_condo_period_payments)
   OR r.debt_payment_id IN (SELECT id FROM _clear_condo_period_payments)
   OR r.payment_type = 'DIRECT';

DELETE FROM aliquot_payment_records r
WHERE r.period_id IN (SELECT id FROM _clear_condo_period_targets)
   OR r.payment_id IN (SELECT id FROM _clear_condo_period_payments);

-- 2) Dependencias directas de pagos y periodos.
DELETE FROM aliquot_payment_extras e
WHERE e.payment_id IN (SELECT id FROM _clear_condo_period_payments);

DELETE FROM condo_period_expense_items i
WHERE i.period_id IN (SELECT id FROM _clear_condo_period_targets);

DELETE FROM condo_period_fixed_fees f
WHERE f.period_id IN (SELECT id FROM _clear_condo_period_targets);

-- En el schema actual period_id tiene ON DELETE SET NULL. Para una limpieza
-- total de periodos se eliminan los movimientos generados por esos periodos,
-- conservando solo movimientos de fondos manuales sin period_id.
DELETE FROM condo_fund_entries f
WHERE f.period_id IN (SELECT id FROM _clear_condo_period_targets);

-- 3) Cabeceras de pago y periodos.
DELETE FROM aliquot_payments ap
WHERE ap.period_id IN (SELECT id FROM _clear_condo_period_targets);

DELETE FROM condo_expense_periods p
WHERE p.id IN (SELECT id FROM _clear_condo_period_targets);

-- 4) Sin periodos no debe quedar mora acumulada respaldada por alicuotas.
UPDATE condo_owners
SET mora_amount = 0;

COMMIT;

SELECT
  condo_expense_periods,
  aliquot_payments,
  aliquot_payment_extras,
  aliquot_payment_records,
  mora_payment_records,
  condo_period_expense_items,
  condo_period_fixed_fees,
  condo_fund_entries,
  'Periodos de condominio eliminados. Revisa Cloudinary si necesitas borrar archivos fisicos.' AS note
FROM _clear_condo_period_summary;
