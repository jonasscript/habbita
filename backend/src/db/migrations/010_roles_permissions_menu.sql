-- ============================================================
-- Migración 010 — Roles, permisos y menú configurable
-- RBAC dinámico con ADMIN como superadministrador.
-- ============================================================

CREATE OR REPLACE FUNCTION pg_temp.rbac_seed_id(seed TEXT)
RETURNS VARCHAR AS $$
  SELECT substr(md5(seed), 1, 8) || '-' ||
         substr(md5(seed), 9, 4) || '-' ||
         substr(md5(seed), 13, 4) || '-' ||
         substr(md5(seed), 17, 4) || '-' ||
         substr(md5(seed), 21, 12);
$$ LANGUAGE SQL IMMUTABLE;

CREATE TABLE IF NOT EXISTS roles (
  id          VARCHAR(36)  NOT NULL PRIMARY KEY,
  code        VARCHAR(50)  NOT NULL UNIQUE,
  name        VARCHAR(100) NOT NULL,
  description TEXT,
  is_system   BOOLEAN      NOT NULL DEFAULT FALSE,
  is_active   BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS permission_components (
  id          VARCHAR(36)  NOT NULL PRIMARY KEY,
  code        VARCHAR(80)  NOT NULL UNIQUE,
  name        VARCHAR(120) NOT NULL,
  description TEXT,
  is_active   BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS permission_actions (
  id          VARCHAR(36)  NOT NULL PRIMARY KEY,
  code        VARCHAR(50)  NOT NULL UNIQUE,
  name        VARCHAR(80)  NOT NULL,
  description TEXT,
  is_active   BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS permissions (
  id           VARCHAR(36)  NOT NULL PRIMARY KEY,
  key          VARCHAR(150) NOT NULL UNIQUE,
  name         VARCHAR(150) NOT NULL,
  description  TEXT,
  component_id VARCHAR(36)  NOT NULL REFERENCES permission_components(id) ON DELETE CASCADE,
  action_id    VARCHAR(36)  NOT NULL REFERENCES permission_actions(id) ON DELETE CASCADE,
  is_active    BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (component_id, action_id)
);

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id       VARCHAR(36) NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id VARCHAR(36) NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE IF NOT EXISTS menu_options (
  id            VARCHAR(36)  NOT NULL PRIMARY KEY,
  name          VARCHAR(100) NOT NULL UNIQUE,
  label         VARCHAR(100) NOT NULL,
  path          VARCHAR(255),
  icon          VARCHAR(50),
  parent_id     VARCHAR(36)  REFERENCES menu_options(id) ON DELETE CASCADE,
  sort_order    INT          NOT NULL DEFAULT 0,
  is_active     BOOLEAN      NOT NULL DEFAULT TRUE,
  is_navigation BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS role_menu_options (
  role_id        VARCHAR(36) NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  menu_option_id VARCHAR(36) NOT NULL REFERENCES menu_options(id) ON DELETE CASCADE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (role_id, menu_option_id)
);

DO $$ BEGIN
  CREATE TRIGGER trg_roles_updated_at
    BEFORE UPDATE ON roles FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER trg_permission_components_updated_at
    BEFORE UPDATE ON permission_components FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER trg_permission_actions_updated_at
    BEFORE UPDATE ON permission_actions FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER trg_permissions_updated_at
    BEFORE UPDATE ON permissions FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER trg_menu_options_updated_at
    BEFORE UPDATE ON menu_options FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

INSERT INTO roles (id, code, name, description, is_system)
SELECT pg_temp.rbac_seed_id('role:' || seed.code), seed.code, seed.name, seed.description, TRUE
FROM (VALUES
  ('ADMIN', 'Administrador del sistema', 'Acceso total a configuración, seguridad y operación.'),
  ('ADMINISTRADOR', 'Administrador operativo', 'Gestión operativa del sistema. Reemplaza al antiguo HR.'),
  ('SUPERVISOR', 'Supervisor', 'Supervisión y operación limitada.'),
  ('EMPLEADO', 'Empleado', 'Acceso básico autenticado.'),
  ('PROPIETARIO', 'Propietario', 'Acceso al portal de propietarios para consultar y cargar comprobantes.')
) AS seed(code, name, description)
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  is_system = TRUE,
  is_active = TRUE;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS role_id VARCHAR(36) REFERENCES roles(id);

DO $$ BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'users'
      AND column_name = 'role'
  ) THEN
    UPDATE users u
    SET role_id = r.id
    FROM roles r
    WHERE u.role_id IS NULL
      AND r.code = CASE u.role::TEXT
        WHEN 'ADMIN' THEN 'ADMIN'
        WHEN 'HR' THEN 'ADMINISTRADOR'
        WHEN 'ADMINISTRADOR' THEN 'ADMINISTRADOR'
        WHEN 'SUPERVISOR' THEN 'SUPERVISOR'
        WHEN 'PROPIETARIO' THEN 'PROPIETARIO'
        ELSE 'EMPLEADO'
      END;
  END IF;
END $$;

UPDATE users
SET role_id = (SELECT id FROM roles WHERE code = 'EMPLEADO')
WHERE role_id IS NULL;

ALTER TABLE users
  ALTER COLUMN role_id SET DEFAULT 'c75ae217-7853-3529-a4f8-218aeb3f96e7';

ALTER TABLE users
  ALTER COLUMN role_id SET NOT NULL;

ALTER TABLE users DROP COLUMN IF EXISTS role;

DO $$ BEGIN
  DROP TYPE IF EXISTS user_role;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

INSERT INTO permission_components (id, code, name, description)
SELECT pg_temp.rbac_seed_id('component:' || seed.code), seed.code, seed.name, seed.description
FROM (VALUES
  ('dashboard', 'Dashboard', 'Panel principal'),
  ('employees', 'Empleados', 'Gestión de empleados'),
  ('departments', 'Departamentos', 'Gestión de departamentos'),
  ('payroll', 'Nómina', 'Períodos y detalles de nómina'),
  ('labor_obligations', 'Obligaciones laborales', 'Obligaciones y pagos laborales'),
  ('vacations', 'Vacaciones', 'Solicitudes y acumulación de vacaciones'),
  ('shifts', 'Turnos', 'Turnos de guardias'),
  ('announcements', 'Comunicados', 'Comunicados internos'),
  ('condo_dashboard', 'Inicio módulo', 'Inicio del módulo de condominio/ciudadela'),
  ('condo_owners', 'Propietarios', 'Gestión de propietarios'),
  ('condo_expenses', 'Gastos de período', 'Catálogo de gastos de período'),
  ('condo_admin_expenses', 'Gastos administrativos', 'Gastos administrativos reales'),
  ('condo_periods', 'Períodos', 'Períodos de alícuotas/cuotas'),
  ('condo_period_detail', 'Detalle de período', 'Detalle, generación, cierre, pagos, comprobantes y correos del período'),
  ('condo_payments', 'Pagos', 'Pagos, comprobantes, OCR y cargos extras'),
  ('condo_morosidad', 'Morosidad', 'Morosidad y pagos de mora'),
  ('condo_reports', 'Reportes', 'Reportes del módulo'),
  ('condo_config', 'Configuración', 'Configuración del módulo'),
  ('condo_funds', 'Fondos', 'Fondos y movimientos'),
  ('condo_provisions', 'Provisiones', 'Catálogo de provisiones'),
  ('owner_portal', 'Portal cliente', 'Portal de propietarios para consultar estado y cargar comprobantes'),
  ('users', 'Usuarios', 'Gestión de usuarios'),
  ('roles', 'Roles', 'Gestión de roles'),
  ('permissions', 'Permisos', 'Gestión de permisos'),
  ('menu_options', 'Opciones de menú', 'Gestión del catálogo de menú'),
  ('role_permissions', 'Permisos por rol', 'Asignación de permisos a roles'),
  ('role_menu_options', 'Menú por rol', 'Asignación de menú a roles')
) AS seed(code, name, description)
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  is_active = TRUE;

INSERT INTO permission_actions (id, code, name, description)
SELECT pg_temp.rbac_seed_id('action:' || seed.code), seed.code, seed.name, seed.description
FROM (VALUES
  ('view', 'Ver', 'Consultar información'),
  ('create', 'Crear', 'Crear registros'),
  ('update', 'Editar', 'Editar registros'),
  ('delete', 'Eliminar', 'Eliminar o desactivar registros'),
  ('approve', 'Aprobar', 'Aprobar o revisar solicitudes'),
  ('generate', 'Generar', 'Generar procesos del módulo'),
  ('close', 'Cerrar', 'Cerrar períodos'),
  ('reopen', 'Reabrir', 'Reabrir períodos cerrados'),
  ('import', 'Importar', 'Importar datos'),
  ('upload', 'Subir archivos', 'Cargar archivos o comprobantes'),
  ('send_email', 'Enviar email', 'Enviar correos del sistema'),
  ('register_payment', 'Registrar pago', 'Registrar pagos'),
  ('manage_mora', 'Gestionar mora', 'Ajustar o pagar mora'),
  ('scan_ocr', 'OCR', 'Procesar OCR o lectura de movimientos'),
  ('download_pdf', 'PDF', 'Descargar documentos PDF')
) AS seed(code, name, description)
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  is_active = TRUE;

INSERT INTO permissions (id, key, name, description, component_id, action_id)
SELECT pg_temp.rbac_seed_id('permission:' || c.code || '.' || a.code),
       c.code || '.' || a.code,
       c.name || ' - ' || a.name,
       a.description || ' en ' || c.name,
       c.id,
       a.id
FROM permission_components c
CROSS JOIN permission_actions a
WHERE NOT EXISTS (
  SELECT 1 FROM permissions p WHERE p.component_id = c.id AND p.action_id = a.id
)
ON CONFLICT (key) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  component_id = EXCLUDED.component_id,
  action_id = EXCLUDED.action_id,
  is_active = TRUE;

INSERT INTO menu_options (id, name, label, path, icon, parent_id, sort_order, is_navigation)
SELECT pg_temp.rbac_seed_id('menu:' || seed.name), seed.name, seed.label, seed.path, seed.icon,
       CASE WHEN seed.parent_name IS NULL THEN NULL ELSE pg_temp.rbac_seed_id('menu:' || seed.parent_name) END,
       seed.sort_order, seed.is_navigation
FROM (VALUES
  ('dashboard', 'Dashboard', '/dashboard', 'pi-home', NULL, 10, TRUE),
  ('employees', 'Empleados', '/employees', 'pi-users', NULL, 20, TRUE),
  ('employees_new', 'Nuevo empleado', '/employees/new', 'pi-user-plus', 'employees', 21, FALSE),
  ('employees_detail', 'Detalle de empleado', '/employees/:id', 'pi-id-card', 'employees', 22, FALSE),
  ('employees_edit', 'Editar empleado', '/employees/:id/edit', 'pi-pencil', 'employees', 23, FALSE),
  ('payroll', 'Nómina', '/payroll', 'pi-money-bill', NULL, 30, TRUE),
  ('payroll_detail', 'Detalle de nómina', '/payroll/:id', 'pi-list', 'payroll', 31, FALSE),
  ('labor_obligations', 'Obligaciones laborales', '/labor-obligations', 'pi-briefcase', NULL, 40, TRUE),
  ('labor_obligations_catalog', 'Catálogo', '/labor-obligations/catalog', 'pi-list-check', 'labor_obligations', 41, TRUE),
  ('labor_obligations_payments', 'Pagos laborales', '/labor-obligations/payments', 'pi-credit-card', 'labor_obligations', 42, TRUE),
  ('vacations', 'Vacaciones', '/vacations', 'pi-sun', NULL, 50, TRUE),
  ('shifts', 'Turnos de guardias', '/shifts', 'pi-calendar', NULL, 60, TRUE),
  ('announcements', 'Comunicados', '/announcements', 'pi-megaphone', NULL, 70, TRUE),
  ('announcements_new', 'Nuevo comunicado', '/announcements/new', 'pi-plus', 'announcements', 71, FALSE),
  ('condominium', 'Condominio', '/condominium', 'pi-building', NULL, 80, TRUE),
  ('condominium_dashboard', 'Inicio', '/condominium', 'pi-home', 'condominium', 81, TRUE),
  ('condominium_owners', 'Propietarios', '/condominium/owners', 'pi-users', 'condominium', 82, TRUE),
  ('condominium_expenses', 'Gastos de período', '/condominium/expenses', 'pi-list-check', 'condominium', 83, TRUE),
  ('condominium_admin_expenses', 'Gastos Admin.', '/condominium/admin-expenses', 'pi-receipt', 'condominium', 84, TRUE),
  ('condominium_periods', 'Períodos', '/condominium/periods', 'pi-calendar', 'condominium', 85, TRUE),
  ('condominium_period_detail', 'Detalle de período', '/condominium/periods/:id', 'pi-list', 'condominium_periods', 86, FALSE),
  ('condominium_morosidad', 'Morosidad', '/condominium/morosidad', 'pi-exclamation-circle', 'condominium', 87, TRUE),
  ('condominium_config', 'Configuración', '/condominium/config', 'pi-cog', 'condominium', 88, TRUE),
  ('condominium_funds', 'Fondos Reserva', '/condominium/funds', 'pi-wallet', 'condominium', 89, TRUE),
  ('condominium_provisions', 'Provisiones', '/condominium/provisions', 'pi-shield', 'condominium', 90, TRUE),
  ('condominium_reports', 'Reportes', '/condominium/reports', 'pi-chart-bar', 'condominium', 91, TRUE),
  ('owner_portal', 'Portal cliente', '/cliente', 'pi-id-card', NULL, 95, TRUE),
  ('owner_portal_summary', 'Resumen', '/cliente/resumen', 'pi-chart-line', 'owner_portal', 96, TRUE),
  ('owner_portal_payments', 'Pagos', '/cliente/pagos', 'pi-cloud-upload', 'owner_portal', 97, TRUE),
  ('owner_portal_history', 'Historial', '/cliente/historial', 'pi-list', 'owner_portal', 98, TRUE),
  ('owner_portal_profile', 'Perfil', '/cliente/perfil', 'pi-user', 'owner_portal', 99, TRUE),
  ('security', 'Seguridad', '/security', 'pi-lock', NULL, 100, TRUE),
  ('security_roles', 'Roles', '/security/roles', 'pi-id-card', 'security', 101, TRUE),
  ('security_permissions', 'Permisos', '/security/permissions', 'pi-key', 'security', 102, TRUE),
  ('security_role_permissions', 'Permisos por rol', '/security/role-permissions', 'pi-user-edit', 'security', 103, TRUE),
  ('security_menu_options', 'Opciones de menú', '/security/menu-options', 'pi-list', 'security', 104, TRUE),
  ('security_role_menu_options', 'Menú por rol', '/security/role-menu-options', 'pi-sitemap', 'security', 105, TRUE)
) AS seed(name, label, path, icon, parent_name, sort_order, is_navigation)
ON CONFLICT (name) DO UPDATE SET
  label = EXCLUDED.label,
  path = EXCLUDED.path,
  icon = EXCLUDED.icon,
  parent_id = EXCLUDED.parent_id,
  sort_order = EXCLUDED.sort_order,
  is_navigation = EXCLUDED.is_navigation,
  is_active = TRUE;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'ADMIN'
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
JOIN permissions p ON TRUE
JOIN permission_components c ON c.id = p.component_id
JOIN permission_actions a ON a.id = p.action_id
WHERE r.code = 'ADMINISTRADOR'
  AND c.code NOT IN ('roles','permissions','menu_options','role_permissions','role_menu_options')
  AND NOT (c.code = 'users' AND a.code IN ('delete'))
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
JOIN permissions p ON TRUE
JOIN permission_components c ON c.id = p.component_id
JOIN permission_actions a ON a.id = p.action_id
WHERE r.code = 'SUPERVISOR'
  AND (
    (c.code IN ('dashboard','vacations','shifts') AND a.code IN ('view','create','update','delete','approve','generate','download_pdf'))
    OR (c.code IN ('employees','condo_dashboard','condo_owners','condo_periods','condo_period_detail','condo_morosidad','condo_reports') AND a.code = 'view')
  )
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
JOIN permissions p ON TRUE
JOIN permission_components c ON c.id = p.component_id
JOIN permission_actions a ON a.id = p.action_id
WHERE r.code = 'EMPLEADO'
  AND c.code IN ('dashboard','vacations','shifts')
  AND a.code = 'view'
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
JOIN permissions p ON TRUE
JOIN permission_components c ON c.id = p.component_id
JOIN permission_actions a ON a.id = p.action_id
WHERE r.code = 'PROPIETARIO'
  AND c.code = 'owner_portal'
  AND a.code IN ('view','update','upload')
ON CONFLICT DO NOTHING;

INSERT INTO role_menu_options (role_id, menu_option_id)
SELECT r.id, mo.id
FROM roles r
CROSS JOIN menu_options mo
WHERE r.code = 'ADMIN'
ON CONFLICT DO NOTHING;

INSERT INTO role_menu_options (role_id, menu_option_id)
SELECT r.id, mo.id
FROM roles r
CROSS JOIN menu_options mo
WHERE r.code = 'ADMINISTRADOR'
  AND mo.name NOT LIKE 'security%'
ON CONFLICT DO NOTHING;

INSERT INTO role_menu_options (role_id, menu_option_id)
SELECT r.id, mo.id
FROM roles r
JOIN menu_options mo ON mo.name IN (
  'dashboard','employees','shifts','vacations',
  'condominium','condominium_dashboard','condominium_owners',
  'condominium_periods','condominium_period_detail',
  'condominium_morosidad','condominium_reports'
)
WHERE r.code = 'SUPERVISOR'
ON CONFLICT DO NOTHING;

INSERT INTO role_menu_options (role_id, menu_option_id)
SELECT r.id, mo.id
FROM roles r
JOIN menu_options mo ON mo.name IN ('dashboard','vacations','shifts')
WHERE r.code = 'EMPLEADO'
ON CONFLICT DO NOTHING;

INSERT INTO role_menu_options (role_id, menu_option_id)
SELECT r.id, mo.id
FROM roles r
JOIN menu_options mo ON mo.name IN (
  'owner_portal',
  'owner_portal_summary',
  'owner_portal_payments',
  'owner_portal_history',
  'owner_portal_profile'
)
WHERE r.code = 'PROPIETARIO'
ON CONFLICT DO NOTHING;

CREATE INDEX IF NOT EXISTS idx_users_role_id ON users(role_id);
CREATE INDEX IF NOT EXISTS idx_permissions_component ON permissions(component_id);
CREATE INDEX IF NOT EXISTS idx_permissions_action ON permissions(action_id);
CREATE INDEX IF NOT EXISTS idx_role_permissions_permission ON role_permissions(permission_id);
CREATE INDEX IF NOT EXISTS idx_menu_options_parent ON menu_options(parent_id);
CREATE INDEX IF NOT EXISTS idx_role_menu_options_menu ON role_menu_options(menu_option_id);
