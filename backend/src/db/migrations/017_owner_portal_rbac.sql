-- Menú y permisos del portal cliente/propietario.

CREATE OR REPLACE FUNCTION pg_temp.rbac_seed_id(seed TEXT)
RETURNS VARCHAR AS $$
  SELECT substr(md5(seed), 1, 8) || '-' ||
         substr(md5(seed), 9, 4) || '-' ||
         substr(md5(seed), 13, 4) || '-' ||
         substr(md5(seed), 17, 4) || '-' ||
         substr(md5(seed), 21, 12);
$$ LANGUAGE SQL IMMUTABLE;

INSERT INTO roles (id, code, name, description, is_system)
VALUES (
  pg_temp.rbac_seed_id('role:PROPIETARIO'),
  'PROPIETARIO',
  'Propietario',
  'Acceso al portal de propietarios para consultar y cargar comprobantes.',
  TRUE
)
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  is_system = TRUE,
  is_active = TRUE;

INSERT INTO permission_components (id, code, name, description)
VALUES (
  pg_temp.rbac_seed_id('component:owner_portal'),
  'owner_portal',
  'Portal cliente',
  'Portal de propietarios para consultar estado y cargar comprobantes'
)
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  is_active = TRUE;

INSERT INTO permissions (id, key, name, description, component_id, action_id)
SELECT pg_temp.rbac_seed_id('permission:owner_portal.' || a.code),
       'owner_portal.' || a.code,
       'Portal cliente - ' || a.name,
       a.description || ' en Portal cliente',
       c.id,
       a.id
FROM permission_components c
JOIN permission_actions a ON a.code IN ('view','update','upload')
WHERE c.code = 'owner_portal'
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
  ('owner_portal', 'Portal cliente', '/cliente', 'pi-id-card', NULL, 95, TRUE),
  ('owner_portal_summary', 'Resumen', '/cliente/resumen', 'pi-chart-line', 'owner_portal', 96, TRUE),
  ('owner_portal_payments', 'Pagos', '/cliente/pagos', 'pi-cloud-upload', 'owner_portal', 97, TRUE),
  ('owner_portal_history', 'Historial', '/cliente/historial', 'pi-list', 'owner_portal', 98, TRUE),
  ('owner_portal_profile', 'Perfil', '/cliente/perfil', 'pi-user', 'owner_portal', 99, TRUE)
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
JOIN permissions p ON p.key IN ('owner_portal.view','owner_portal.update','owner_portal.upload')
WHERE r.code = 'PROPIETARIO'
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
