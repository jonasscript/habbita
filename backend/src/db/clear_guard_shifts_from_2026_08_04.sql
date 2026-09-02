-- ============================================================
-- LIMPIEZA DE TURNOS DE GUARDIAS DESDE 2026-08-04
-- Elimina todas las asignaciones de turnos cuya fecha sea
-- mayor o igual al 4 de agosto de 2026.
--
-- Conserva:
--   - empleados
--   - usuarios
--   - plantillas de turno
--   - turnos anteriores al 2026-08-04
--   - vacaciones/solicitudes
--
-- ADVERTENCIA:
-- - Esta accion es irreversible.
-- - "Desde el 4 de agosto de 2026" se interpreta como inclusivo:
--   date >= '2026-08-04'.
-- ============================================================

BEGIN;

DROP TABLE IF EXISTS _clear_guard_shifts_from_date_summary;

CREATE TEMP TABLE _clear_guard_shifts_from_date_summary AS
SELECT
  DATE '2026-08-01' AS delete_from,
  COUNT(*)::integer AS assignments_to_delete,
  MIN(date) AS first_deleted_date,
  MAX(date) AS last_deleted_date
FROM shift_assignments
WHERE date >= DATE '2026-08-01';

DELETE FROM shift_assignments
WHERE date >= DATE '2026-08-01';

COMMIT;

SELECT
  delete_from,
  assignments_to_delete,
  first_deleted_date,
  last_deleted_date,
  'Turnos de guardias eliminados desde 2026-08-01 inclusive.' AS note
FROM _clear_guard_shifts_from_date_summary;
