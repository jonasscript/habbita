-- ============================================================
-- LIMPIEZA TOTAL DE DATOS OPERATIVOS DE CONDOMINIO
--
-- Elimina:
-- - propietarios / residentes y vínculos con portal
-- - períodos abiertos, aprobados y cerrados
-- - alícuotas, pagos, comprobantes, cargos extras
-- - registros históricos de pago y mora
-- - solicitudes de pago del portal
-- - snapshots de cuotas fijas y gastos de período
-- - movimientos de fondos y gastos administrativos reales
--
-- Conserva:
-- - users, roles, permisos, menú y sesiones
-- - condo_config
-- - catálogos/configuración del módulo:
--   condo_expense_items, provision_catalog
--
-- ADVERTENCIA:
-- - Esta acción es irreversible.
-- - Los archivos cargados en Cloudinary no se eliminan desde SQL.
-- - Ejecutar solo después de hacer backup.
-- ============================================================

BEGIN;

DROP TABLE IF EXISTS _clear_condo_all_summary;

CREATE TEMP TABLE _clear_condo_all_summary (
  owner_payment_requests INTEGER DEFAULT 0,
  mora_payment_records INTEGER DEFAULT 0,
  aliquot_payment_records INTEGER DEFAULT 0,
  aliquot_payment_extras INTEGER DEFAULT 0,
  aliquot_payments INTEGER DEFAULT 0,
  condo_period_fixed_fees INTEGER DEFAULT 0,
  condo_period_expense_items INTEGER DEFAULT 0,
  condo_fund_entries INTEGER DEFAULT 0,
  condo_admin_expenses INTEGER DEFAULT 0,
  condo_expense_periods INTEGER DEFAULT 0,
  owner_user_links INTEGER DEFAULT 0,
  condo_owners INTEGER DEFAULT 0,
  announcements_owner_refs INTEGER DEFAULT 0
);

INSERT INTO _clear_condo_all_summary DEFAULT VALUES;

DO $$
DECLARE
  v_count INTEGER;
BEGIN
  IF to_regclass('owner_payment_requests') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM owner_payment_requests' INTO v_count;
    UPDATE _clear_condo_all_summary SET owner_payment_requests = v_count;
  END IF;

  IF to_regclass('mora_payment_records') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM mora_payment_records' INTO v_count;
    UPDATE _clear_condo_all_summary SET mora_payment_records = v_count;
  END IF;

  IF to_regclass('aliquot_payment_records') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM aliquot_payment_records' INTO v_count;
    UPDATE _clear_condo_all_summary SET aliquot_payment_records = v_count;
  END IF;

  IF to_regclass('aliquot_payment_extras') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM aliquot_payment_extras' INTO v_count;
    UPDATE _clear_condo_all_summary SET aliquot_payment_extras = v_count;
  END IF;

  IF to_regclass('aliquot_payments') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM aliquot_payments' INTO v_count;
    UPDATE _clear_condo_all_summary SET aliquot_payments = v_count;
  END IF;

  IF to_regclass('condo_period_fixed_fees') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM condo_period_fixed_fees' INTO v_count;
    UPDATE _clear_condo_all_summary SET condo_period_fixed_fees = v_count;
  END IF;

  IF to_regclass('condo_period_expense_items') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM condo_period_expense_items' INTO v_count;
    UPDATE _clear_condo_all_summary SET condo_period_expense_items = v_count;
  END IF;

  IF to_regclass('condo_fund_entries') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM condo_fund_entries' INTO v_count;
    UPDATE _clear_condo_all_summary SET condo_fund_entries = v_count;
  END IF;

  IF to_regclass('condo_admin_expenses') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM condo_admin_expenses' INTO v_count;
    UPDATE _clear_condo_all_summary SET condo_admin_expenses = v_count;
  END IF;

  IF to_regclass('condo_expense_periods') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM condo_expense_periods' INTO v_count;
    UPDATE _clear_condo_all_summary SET condo_expense_periods = v_count;
  END IF;

  IF to_regclass('owner_user_links') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM owner_user_links' INTO v_count;
    UPDATE _clear_condo_all_summary SET owner_user_links = v_count;
  END IF;

  IF to_regclass('condo_owners') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM condo_owners' INTO v_count;
    UPDATE _clear_condo_all_summary SET condo_owners = v_count;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'announcements'
      AND column_name = 'single_owner_id'
  ) THEN
    -- Esta columna existe solo si está aplicada la migración 022.
    UPDATE _clear_condo_all_summary
    SET announcements_owner_refs = (
      SELECT COUNT(*)
      FROM announcements
      WHERE single_owner_id IS NOT NULL
    );
  END IF;
END $$;

-- 1) Quitar referencias suaves hacia propietarios.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'announcements'
      AND column_name = 'single_owner_id'
  ) THEN
    UPDATE announcements
    SET single_owner_id = NULL
    WHERE single_owner_id IS NOT NULL;
  END IF;
END $$;

-- 2) Solicitudes y registros históricos que no tienen FK fuerte en todo el schema.
DO $$
BEGIN
  IF to_regclass('owner_payment_requests') IS NOT NULL THEN
    EXECUTE 'DELETE FROM owner_payment_requests';
  END IF;

  IF to_regclass('mora_payment_records') IS NOT NULL THEN
    EXECUTE 'DELETE FROM mora_payment_records';
  END IF;

  IF to_regclass('aliquot_payment_records') IS NOT NULL THEN
    EXECUTE 'DELETE FROM aliquot_payment_records';
  END IF;
END $$;

-- 3) Dependencias directas de pagos y períodos.
DO $$
BEGIN
  IF to_regclass('aliquot_payment_extras') IS NOT NULL THEN
    EXECUTE 'DELETE FROM aliquot_payment_extras';
  END IF;

  IF to_regclass('condo_period_fixed_fees') IS NOT NULL THEN
    EXECUTE 'DELETE FROM condo_period_fixed_fees';
  END IF;

  IF to_regclass('condo_period_expense_items') IS NOT NULL THEN
    EXECUTE 'DELETE FROM condo_period_expense_items';
  END IF;
END $$;

-- 4) Datos financieros/operativos del módulo.
DO $$
BEGIN
  IF to_regclass('condo_fund_entries') IS NOT NULL THEN
    EXECUTE 'DELETE FROM condo_fund_entries';
  END IF;

  IF to_regclass('condo_admin_expenses') IS NOT NULL THEN
    EXECUTE 'DELETE FROM condo_admin_expenses';
  END IF;
END $$;

-- 5) Cabeceras.
DO $$
BEGIN
  IF to_regclass('aliquot_payments') IS NOT NULL THEN
    EXECUTE 'DELETE FROM aliquot_payments';
  END IF;

  IF to_regclass('condo_expense_periods') IS NOT NULL THEN
    EXECUTE 'DELETE FROM condo_expense_periods';
  END IF;
END $$;

-- 6) Propietarios/residentes. Conserva usuarios, pero elimina sus vínculos
--    con propiedades y limpia la referencia legacy condo_owners.user_id al
--    borrar la fila de propietario.
DO $$
BEGIN
  IF to_regclass('owner_user_links') IS NOT NULL THEN
    EXECUTE 'DELETE FROM owner_user_links';
  END IF;

  IF to_regclass('condo_owners') IS NOT NULL THEN
    EXECUTE 'DELETE FROM condo_owners';
  END IF;
END $$;

COMMIT;

SELECT
  owner_payment_requests,
  mora_payment_records,
  aliquot_payment_records,
  aliquot_payment_extras,
  aliquot_payments,
  condo_period_fixed_fees,
  condo_period_expense_items,
  condo_fund_entries,
  condo_admin_expenses,
  condo_expense_periods,
  owner_user_links,
  condo_owners,
  announcements_owner_refs,
  'Datos operativos de condominio eliminados. Se conservaron usuarios, seguridad, condo_config y catálogos.' AS note
FROM _clear_condo_all_summary;
