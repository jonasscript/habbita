-- Regulariza la mora acumulada de propietarios contra los saldos vencidos reales.
--
-- Regla contable:
-- condo_owners.mora_amount debe reflejar la suma pendiente de aliquot_payments
-- en estado OVERDUE. Los abonos a mora ya aplicados se conservan porque reducen
-- aliquot_payments.paid_amount y, por tanto, reducen este cálculo.

UPDATE condo_owners o
SET mora_amount = COALESCE(debt.total_mora, 0),
    updated_at = NOW()
FROM (
  SELECT
    owner_id,
    SUM(GREATEST(0, ap.aliquot_amount + COALESCE(extras.total_extras, 0) - ap.paid_amount)) AS total_mora
  FROM aliquot_payments ap
  LEFT JOIN (
    SELECT payment_id, SUM(amount) AS total_extras
    FROM aliquot_payment_extras
    GROUP BY payment_id
  ) extras ON extras.payment_id = ap.id
  WHERE ap.status = 'OVERDUE'
  GROUP BY owner_id
) debt
WHERE debt.owner_id = o.id;

UPDATE condo_owners o
SET mora_amount = 0,
    updated_at = NOW()
WHERE NOT EXISTS (
  SELECT 1
  FROM aliquot_payments ap
  WHERE ap.owner_id = o.id
    AND ap.status = 'OVERDUE'
);
