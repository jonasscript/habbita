-- ============================================================
-- LIMPIEZA DE ENTRENAMIENTO DE MOVIMIENTOS BANCARIOS
--
-- Elimina todos los patrones aprendidos para conciliacion automatica
-- de movimientos Excel y permite partir de 0.
--
-- Conserva:
-- - pagos registrados
-- - comprobantes y referencias bancarias ya auditadas
-- - propietarios, periodos y alicuotas
--
-- ADVERTENCIA:
-- - Esta accion es irreversible.
-- - Luego de ejecutarla, las primeras importaciones volveran a depender
--   de coincidencia por nombre del concepto y monto pendiente.
-- ============================================================

BEGIN;

DROP TABLE IF EXISTS _clear_bank_movement_training_summary;

CREATE TEMP TABLE _clear_bank_movement_training_summary (
  deleted_patterns INTEGER DEFAULT 0
);

INSERT INTO _clear_bank_movement_training_summary DEFAULT VALUES;

DO $$
DECLARE
  v_count INTEGER;
BEGIN
  IF to_regclass('condo_bank_movement_patterns') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM condo_bank_movement_patterns' INTO v_count;
    UPDATE _clear_bank_movement_training_summary SET deleted_patterns = v_count;
    EXECUTE 'DELETE FROM condo_bank_movement_patterns';
  END IF;
END $$;

COMMIT;

SELECT * FROM _clear_bank_movement_training_summary;
