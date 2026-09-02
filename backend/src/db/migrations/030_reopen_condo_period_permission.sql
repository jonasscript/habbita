CREATE OR REPLACE FUNCTION pg_temp.rbac_seed_id(seed TEXT)
RETURNS VARCHAR AS $$
  SELECT substr(md5(seed), 1, 8) || '-' ||
         substr(md5(seed), 9, 4) || '-' ||
         substr(md5(seed), 13, 4) || '-' ||
         substr(md5(seed), 17, 4) || '-' ||
         substr(md5(seed), 21, 12);
$$ LANGUAGE SQL IMMUTABLE;

INSERT INTO permission_actions (id, code, name, description)
SELECT pg_temp.rbac_seed_id('action:reopen'), 'reopen', 'Reabrir', 'Reabrir períodos cerrados'
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  is_active = TRUE;

INSERT INTO permissions (id, key, name, description, component_id, action_id)
SELECT pg_temp.rbac_seed_id('permission:' || c.code || '.reopen'),
       c.code || '.reopen',
       c.name || ' - Reabrir',
       'Reabrir períodos cerrados en ' || c.name,
       c.id,
       a.id
FROM permission_components c
JOIN permission_actions a ON a.code = 'reopen'
WHERE c.code IN ('condo_periods', 'condo_period_detail')
ON CONFLICT (key) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  component_id = EXCLUDED.component_id,
  action_id = EXCLUDED.action_id,
  is_active = TRUE;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
JOIN permissions p ON p.key IN ('condo_periods.reopen', 'condo_period_detail.reopen')
WHERE r.code IN ('ADMIN', 'ADMINISTRADOR')
ON CONFLICT DO NOTHING;
