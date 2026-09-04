-- Gestion de politica, permisos y menu para intentos de inicio de sesion.

CREATE OR REPLACE FUNCTION pg_temp.login_security_seed_id(seed TEXT)
RETURNS VARCHAR AS $$
  SELECT substr(md5(seed), 1, 8) || '-' ||
         substr(md5(seed), 9, 4) || '-' ||
         substr(md5(seed), 13, 4) || '-' ||
         substr(md5(seed), 17, 4) || '-' ||
         substr(md5(seed), 21, 12);
$$ LANGUAGE SQL IMMUTABLE;

CREATE TABLE IF NOT EXISTS login_security_settings (
  id                  VARCHAR(36) NOT NULL PRIMARY KEY DEFAULT 'default',
  max_failed_attempts INT         NOT NULL DEFAULT 5 CHECK (max_failed_attempts BETWEEN 1 AND 20),
  window_minutes      INT         NOT NULL DEFAULT 15 CHECK (window_minutes BETWEEN 1 AND 1440),
  lockout_minutes     INT         NOT NULL DEFAULT 15 CHECK (lockout_minutes BETWEEN 1 AND 1440),
  retention_days      INT         NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 365),
  updated_by          VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO login_security_settings (id)
VALUES ('default')
ON CONFLICT (id) DO NOTHING;

DO $$ BEGIN
  CREATE TRIGGER trg_login_security_settings_updated_at
    BEFORE UPDATE ON login_security_settings FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

INSERT INTO permission_components (id, code, name, description)
VALUES (
  pg_temp.login_security_seed_id('component:login_attempts'),
  'login_attempts',
  'Intentos de login',
  'Auditoria, bloqueos y configuracion de intentos de inicio de sesion'
)
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  is_active = TRUE;

INSERT INTO permissions (id, key, name, description, component_id, action_id)
SELECT pg_temp.login_security_seed_id('permission:login_attempts.' || a.code),
       'login_attempts.' || a.code,
       'Intentos de login - ' || a.name,
       a.description || ' en Intentos de login',
       c.id,
       a.id
FROM permission_components c
JOIN permission_actions a ON a.code IN ('view', 'update', 'delete')
WHERE c.code = 'login_attempts'
ON CONFLICT (key) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  component_id = EXCLUDED.component_id,
  action_id = EXCLUDED.action_id,
  is_active = TRUE;

INSERT INTO menu_options (id, name, label, path, icon, parent_id, sort_order, is_navigation)
SELECT pg_temp.login_security_seed_id('menu:security_login_attempts'),
       'security_login_attempts',
       'Intentos de login',
       '/security/login-attempts',
       'pi-shield',
       parent.id,
       106,
       TRUE
FROM menu_options parent
WHERE parent.name = 'security'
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
  AND p.key LIKE 'login_attempts.%'
ON CONFLICT DO NOTHING;

INSERT INTO role_menu_options (role_id, menu_option_id)
SELECT r.id, mo.id
FROM roles r
JOIN menu_options mo ON mo.name = 'security_login_attempts'
WHERE r.code = 'ADMIN'
ON CONFLICT DO NOTHING;
