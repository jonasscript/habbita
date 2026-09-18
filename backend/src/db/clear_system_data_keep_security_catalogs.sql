-- ============================================================
-- HABBITA - LIMPIEZA GENERAL DE DATOS DEL SISTEMA
--
-- Objetivo:
--   Borrar todos los datos operativos/transaccionales y dejar la base lista
--   para cargar datos reales desde cero.
--
-- Conserva unicamente:
--   - users
--   - roles
--   - permission_components
--   - permission_actions
--   - permissions
--   - role_permissions
--   - menu_options
--   - role_menu_options
--   - login_security_settings
--   - api_rate_limit_settings
--
-- Borra, entre otros:
--   - empleados, departamentos, nomina, vacaciones, turnos, prestamos
--   - comunicados y adjuntos
--   - propietarios/residentes, periodos, alicuotas, pagos, comprobantes
--   - adelantos históricos, configuraciones de descuento y reservas de saldo
--   - gastos, fondos, provisiones, movimientos bancarios entrenados
--   - auditoria de intentos de login y bloqueos/rate-limit
--
-- ADVERTENCIAS:
--   - Esta accion es irreversible. Ejecutar solo despues de un backup.
--   - No borra archivos externos en Cloudinary/S3/disco.
--   - Usa RESTRICT a proposito: si PostgreSQL detecta que una tabla conservada
--     depende de una tabla a borrar, el script fallara antes de borrar.
--
-- Ejemplo:
--   psql -U <usuario> -d <base> -f backend/src/db/clear_system_data_keep_security_catalogs.sql
-- ============================================================

BEGIN;

-- Evita el NOTICE de DROP TABLE IF EXISTS cuando el script se ejecuta por
-- primera vez y, si se reutiliza la misma sesión, limpia el resumen anterior.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_class c
    WHERE c.relnamespace = pg_my_temp_schema()
      AND c.relname = '_clear_system_keep_security_summary'
  ) THEN
    EXECUTE 'TRUNCATE TABLE _clear_system_keep_security_summary';
  ELSE
    CREATE TEMP TABLE _clear_system_keep_security_summary (
      table_name TEXT PRIMARY KEY,
      rows_before BIGINT NOT NULL DEFAULT 0
    );
  END IF;
END $$;

DO $$
DECLARE
  -- Todo catálogo de seguridad se preserva. Las tablas operativas se obtienen
  -- dinámicamente del esquema; por eso nuevas entidades como
  -- condo_discount_configurations y sus reservas se incluyen en la
  -- limpieza sin tener que mantener una lista manual propensa a omisiones.
  protected_tables CONSTANT TEXT[] := ARRAY[
    'users',
    'roles',
    'permission_components',
    'permission_actions',
    'permissions',
    'role_permissions',
    'menu_options',
    'role_menu_options',
    'login_security_settings',
    'api_rate_limit_settings'
  ];
  table_record RECORD;
  truncate_sql TEXT;
BEGIN
  FOR table_record IN
    SELECT t.table_schema, t.table_name
    FROM information_schema.tables t
    WHERE t.table_schema = current_schema()
      AND t.table_type = 'BASE TABLE'
      AND t.table_name <> ALL (protected_tables)
    ORDER BY t.table_name
  LOOP
    EXECUTE format(
      'INSERT INTO _clear_system_keep_security_summary(table_name, rows_before) SELECT %L, COUNT(*) FROM %I.%I',
      table_record.table_name,
      table_record.table_schema,
      table_record.table_name
    );
  END LOOP;

  SELECT string_agg(format('%I.%I', t.table_schema, t.table_name), ', ' ORDER BY t.table_name)
    INTO truncate_sql
  FROM information_schema.tables t
  WHERE t.table_schema = current_schema()
    AND t.table_type = 'BASE TABLE'
    AND t.table_name <> ALL (protected_tables);

  IF truncate_sql IS NOT NULL THEN
    EXECUTE 'TRUNCATE TABLE ' || truncate_sql || ' RESTART IDENTITY RESTRICT';
  END IF;
END $$;

-- Asegurar que las filas default de configuracion de seguridad sigan presentes.
INSERT INTO login_security_settings (id)
VALUES ('default')
ON CONFLICT (id) DO NOTHING;

INSERT INTO api_rate_limit_settings (id)
VALUES ('default')
ON CONFLICT (id) DO NOTHING;

COMMIT;

SELECT
  table_name,
  rows_before
FROM _clear_system_keep_security_summary
WHERE rows_before > 0
ORDER BY table_name;
