-- ============================================================
-- RESTABLECER EL ÚLTIMO PERÍODO ABIERTO DEL PROPIETARIO
-- Compatible con DBeaver y PostgreSQL.
--
-- El script NO modifica períodos CLOSED.
-- ============================================================

BEGIN;

-- ============================================================
-- CONFIGURACIÓN: edita únicamente estos valores
-- ============================================================
CREATE TEMP TABLE _reset_open_period_config (
  unit_number    TEXT    NOT NULL,
  confirm_update BOOLEAN NOT NULL
) ON COMMIT DROP;

INSERT INTO _reset_open_period_config (unit_number, confirm_update)
VALUES (
  'Z-8',  -- Cambia aquí el predio
  FALSE   -- FALSE = vista previa; TRUE = aplicar el cambio
);

-- Busca el período más reciente que todavía no está cerrado para el predio.
-- Se conserva el monto pagado; solo se corrige el estado del pago.
CREATE TEMP TABLE _reset_open_period_target ON COMMIT DROP AS
SELECT
  o.id AS owner_id,
  o.unit_number,
  o.name AS owner_name,
  o.mora_amount AS owner_mora_before,
  cep.id AS period_id,
  cep.year,
  cep.month,
  cep.period_type,
  cep.status AS period_status,
  ap.id AS payment_id,
  ap.status AS payment_status_before,
  ap.aliquot_amount,
  ap.paid_amount,
  COALESCE((
    SELECT SUM(e.amount)
    FROM aliquot_payment_extras e
    WHERE e.payment_id = ap.id
  ), 0)::numeric AS extras_amount,
  CASE
    WHEN ap.paid_amount >= ap.aliquot_amount + COALESCE((
      SELECT SUM(e.amount)
      FROM aliquot_payment_extras e
      WHERE e.payment_id = ap.id
    ), 0) - 0.01
      THEN 'PAID'::payment_status
    WHEN ap.paid_amount > 0.01
      THEN 'PARTIAL'::payment_status
    ELSE 'PENDING'::payment_status
  END AS payment_status_after
FROM _reset_open_period_config cfg
JOIN condo_owners o
  ON o.unit_number = cfg.unit_number
JOIN LATERAL (
  SELECT ap1.*, cep1.year, cep1.month, cep1.period_type
  FROM aliquot_payments ap1
  JOIN condo_expense_periods cep1 ON cep1.id = ap1.period_id
  WHERE ap1.owner_id = o.id
    AND cep1.status <> 'CLOSED'
  ORDER BY cep1.year DESC, cep1.month DESC, cep1.created_at DESC, cep1.id DESC
  LIMIT 1
) ap ON TRUE
JOIN condo_expense_periods cep ON cep.id = ap.period_id;

-- ============================================================
-- VISTA PREVIA: se muestra siempre antes de aplicar el cambio
-- ============================================================
SELECT
  cfg.unit_number AS requested_unit_number,
  cfg.confirm_update,
  t.owner_name,
  t.period_id,
  t.year,
  t.month,
  t.period_type,
  t.period_status,
  t.payment_id,
  t.payment_status_before,
  t.payment_status_after,
  t.aliquot_amount,
  t.extras_amount,
  t.paid_amount,
  t.owner_mora_before,
  CASE WHEN t.payment_status_before IN ('OVERDUE', 'PARTIAL')
       THEN GREATEST(0, t.aliquot_amount + t.extras_amount - t.paid_amount)
       ELSE 0
  END AS mora_removed_if_applied,
  CASE WHEN cfg.confirm_update
       THEN 'se aplicará el cambio'
       ELSE 'solo vista previa'
  END AS action
FROM _reset_open_period_config cfg
LEFT JOIN _reset_open_period_target t
  ON t.unit_number = cfg.unit_number;

-- ============================================================
-- APLICACIÓN: solo se ejecuta con confirm_update = TRUE
-- ============================================================
UPDATE aliquot_payments ap
SET status = target.payment_status_after
FROM _reset_open_period_target target
JOIN _reset_open_period_config cfg
  ON cfg.unit_number = target.unit_number
WHERE ap.id = target.payment_id
  AND cfg.confirm_update = TRUE;

-- Recalcula la mora real del propietario, excluyendo pagos PENDING.
UPDATE condo_owners o
SET mora_amount = COALESCE((
      SELECT SUM(GREATEST(
        0,
        ap.aliquot_amount
          + COALESCE((
              SELECT SUM(e.amount)
              FROM aliquot_payment_extras e
              WHERE e.payment_id = ap.id
            ), 0)
          - ap.paid_amount
      ))
      FROM aliquot_payments ap
      WHERE ap.owner_id = o.id
        AND ap.status IN ('OVERDUE', 'PARTIAL')
    ), 0),
    updated_at = NOW()
FROM _reset_open_period_target target
JOIN _reset_open_period_config cfg
  ON cfg.unit_number = target.unit_number
WHERE o.id = target.owner_id
  AND cfg.confirm_update = TRUE;

-- Resultado final
SELECT
  cfg.unit_number,
  cfg.confirm_update,
  t.period_id,
  t.year,
  t.month,
  t.payment_status_before,
  ap.status AS payment_status_after,
  o.mora_amount AS owner_mora_after,
  CASE WHEN cfg.confirm_update
       THEN 'Cambio aplicado. El período abierto no queda en mora.'
       ELSE 'Vista previa: no se modificó nada. Cambia confirm_update a TRUE para aplicar.'
  END AS result
FROM _reset_open_period_config cfg
LEFT JOIN _reset_open_period_target t
  ON t.unit_number = cfg.unit_number
LEFT JOIN aliquot_payments ap
  ON ap.id = t.payment_id
LEFT JOIN condo_owners o
  ON o.id = t.owner_id;

COMMIT;
