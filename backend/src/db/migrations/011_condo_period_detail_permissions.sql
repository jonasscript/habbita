-- ============================================================
-- Migración 011 — Permisos específicos para detalle de período
-- Crea condo_period_detail.* y conserva accesos existentes copiando
-- permisos equivalentes desde condo_periods/condo_payments.
-- ============================================================

CREATE OR REPLACE FUNCTION pg_temp.rbac_seed_id(seed TEXT)
RETURNS VARCHAR AS $$
  SELECT substr(md5(seed), 1, 8) || '-' ||
         substr(md5(seed), 9, 4) || '-' ||
         substr(md5(seed), 13, 4) || '-' ||
         substr(md5(seed), 17, 4) || '-' ||
         substr(md5(seed), 21, 12);
$$ LANGUAGE SQL IMMUTABLE;

INSERT INTO permission_components (id, code, name, description)
VALUES (
  pg_temp.rbac_seed_id('component:condo_period_detail'),
  'condo_period_detail',
  'Detalle de período',
  'Detalle, generación, cierre, pagos, comprobantes y correos del período'
)
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  is_active = TRUE;

INSERT INTO permissions (id, key, name, description, component_id, action_id)
SELECT pg_temp.rbac_seed_id('permission:condo_period_detail.' || a.code),
       'condo_period_detail.' || a.code,
       c.name || ' - ' || a.name,
       a.description || ' en ' || c.name,
       c.id,
       a.id
FROM permission_components c
CROSS JOIN permission_actions a
WHERE c.code = 'condo_period_detail'
ON CONFLICT (key) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  component_id = EXCLUDED.component_id,
  action_id = EXCLUDED.action_id,
  is_active = TRUE;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
JOIN permission_components c ON c.id = p.component_id
WHERE r.code IN ('ADMIN', 'ADMINISTRADOR')
  AND c.code = 'condo_period_detail'
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT DISTINCT rp.role_id, target_permission.id
FROM role_permissions rp
JOIN permissions source_permission ON source_permission.id = rp.permission_id
JOIN permission_components source_component ON source_component.id = source_permission.component_id
JOIN permission_actions action ON action.id = source_permission.action_id
JOIN permissions target_permission ON target_permission.key = 'condo_period_detail.' || action.code
WHERE (
    source_component.code = 'condo_periods'
    AND action.code IN ('view', 'generate', 'close')
  )
  OR (
    source_component.code = 'condo_payments'
    AND action.code IN ('register_payment', 'upload', 'scan_ocr', 'update', 'delete', 'download_pdf', 'send_email')
  )
ON CONFLICT DO NOTHING;

