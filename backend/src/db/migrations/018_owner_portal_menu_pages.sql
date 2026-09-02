-- Subpáginas del portal cliente para navegar resumen, pagos, historial y perfil.

CREATE OR REPLACE FUNCTION pg_temp.rbac_seed_id(seed TEXT)
RETURNS VARCHAR AS $$
  SELECT substr(md5(seed), 1, 8) || '-' ||
         substr(md5(seed), 9, 4) || '-' ||
         substr(md5(seed), 13, 4) || '-' ||
         substr(md5(seed), 17, 4) || '-' ||
         substr(md5(seed), 21, 12);
$$ LANGUAGE SQL IMMUTABLE;

INSERT INTO menu_options (id, name, label, path, icon, parent_id, sort_order, is_navigation)
SELECT pg_temp.rbac_seed_id('menu:' || seed.name), seed.name, seed.label, seed.path, seed.icon,
       pg_temp.rbac_seed_id('menu:owner_portal'),
       seed.sort_order,
       TRUE
FROM (VALUES
  ('owner_portal_summary', 'Resumen', '/cliente/resumen', 'pi-chart-line', 96),
  ('owner_portal_payments', 'Pagos', '/cliente/pagos', 'pi-cloud-upload', 97),
  ('owner_portal_history', 'Historial', '/cliente/historial', 'pi-list', 98),
  ('owner_portal_profile', 'Perfil', '/cliente/perfil', 'pi-user', 99)
) AS seed(name, label, path, icon, sort_order)
ON CONFLICT (name) DO UPDATE SET
  label = EXCLUDED.label,
  path = EXCLUDED.path,
  icon = EXCLUDED.icon,
  parent_id = EXCLUDED.parent_id,
  sort_order = EXCLUDED.sort_order,
  is_navigation = TRUE,
  is_active = TRUE;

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
