-- ============================================================
-- Migración 021 — Menú de solicitudes de comprobantes
-- ============================================================

CREATE OR REPLACE FUNCTION pg_temp.rbac_seed_id(seed TEXT)
RETURNS VARCHAR AS $$
  SELECT substr(md5(seed), 1, 8) || '-' ||
         substr(md5(seed), 9, 4) || '-' ||
         substr(md5(seed), 13, 4) || '-' ||
         substr(md5(seed), 17, 4) || '-' ||
         substr(md5(seed), 21, 12);
$$ LANGUAGE SQL IMMUTABLE;

INSERT INTO menu_options (id, name, label, path, icon, parent_id, sort_order, is_navigation)
SELECT
  pg_temp.rbac_seed_id('menu:condominium_payment_requests'),
  'condominium_payment_requests',
  'Solicitudes',
  '/condominium/payment-requests',
  'pi-inbox',
  pg_temp.rbac_seed_id('menu:condominium'),
  87,
  TRUE
ON CONFLICT (name) DO UPDATE SET
  label = EXCLUDED.label,
  path = EXCLUDED.path,
  icon = EXCLUDED.icon,
  parent_id = EXCLUDED.parent_id,
  sort_order = EXCLUDED.sort_order,
  is_navigation = TRUE,
  is_active = TRUE;

UPDATE menu_options
SET sort_order = seed.sort_order
FROM (VALUES
  ('condominium_morosidad', 88),
  ('condominium_config', 89),
  ('condominium_funds', 90),
  ('condominium_provisions', 91),
  ('condominium_reports', 92)
) AS seed(name, sort_order)
WHERE menu_options.name = seed.name;

INSERT INTO role_menu_options (role_id, menu_option_id)
SELECT r.id, mo.id
FROM roles r
JOIN menu_options mo ON mo.name = 'condominium_payment_requests'
WHERE r.code IN ('ADMIN', 'ADMINISTRADOR')
ON CONFLICT DO NOTHING;
