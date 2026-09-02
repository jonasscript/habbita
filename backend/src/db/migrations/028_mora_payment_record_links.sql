ALTER TABLE mora_payment_records
  ADD COLUMN IF NOT EXISTS aliquot_payment_record_id VARCHAR(36);

CREATE INDEX IF NOT EXISTS idx_mora_payment_records_payment_record
  ON mora_payment_records(aliquot_payment_record_id);

WITH candidate_groups AS (
  SELECT
    pr.id AS payment_record_id,
    ARRAY_AGG(mr.id ORDER BY mr.created_at, mr.id) AS mora_record_ids,
    COUNT(*) AS mora_record_count,
    ROUND(SUM(mr.amount)::numeric, 2) AS mora_total,
    ROUND(pr.amount_for_mora::numeric, 2) AS record_mora_total
  FROM aliquot_payment_records pr
  JOIN mora_payment_records mr
    ON mr.aliquot_payment_id = pr.payment_id
   AND mr.owner_id = pr.owner_id
   AND mr.payment_date = pr.payment_date
   AND COALESCE(mr.proof_public_id, '') = COALESCE(pr.proof_public_id, '')
   AND mr.aliquot_payment_record_id IS NULL
  WHERE pr.amount_for_mora > 0
  GROUP BY pr.id, pr.amount_for_mora
),
unambiguous AS (
  SELECT payment_record_id, mora_record_ids
  FROM candidate_groups
  WHERE mora_total = record_mora_total
    AND (
      SELECT COUNT(*)
      FROM candidate_groups other_group
      WHERE other_group.mora_record_ids && candidate_groups.mora_record_ids
    ) = 1
)
UPDATE mora_payment_records mr
SET aliquot_payment_record_id = unambiguous.payment_record_id
FROM unambiguous
WHERE mr.id = ANY(unambiguous.mora_record_ids)
  AND mr.aliquot_payment_record_id IS NULL;

CREATE OR REPLACE FUNCTION pg_temp.rbac_seed_id(seed TEXT)
RETURNS VARCHAR AS $$
  SELECT substr(md5(seed), 1, 8) || '-' ||
         substr(md5(seed), 9, 4) || '-' ||
         substr(md5(seed), 13, 4) || '-' ||
         substr(md5(seed), 17, 4) || '-' ||
         substr(md5(seed), 21, 12);
$$ LANGUAGE SQL IMMUTABLE;

INSERT INTO menu_options (id, name, label, path, icon, parent_id, sort_order, is_navigation)
SELECT pg_temp.rbac_seed_id('menu:condominium_resident_history'),
       'condominium_resident_history',
       'Historial residente',
       '/condominium/resident-history',
       'pi-id-card',
       pg_temp.rbac_seed_id('menu:condominium'),
       89,
       TRUE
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
JOIN menu_options mo ON mo.name = 'condominium_resident_history'
WHERE r.code IN ('ADMIN','ADMINISTRADOR','SUPERVISOR')
ON CONFLICT DO NOTHING;
