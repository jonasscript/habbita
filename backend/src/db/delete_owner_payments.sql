-- ============================================================
-- HABBITA — ELIMINAR ÚNICAMENTE EL ÚLTIMO PAGO DE UN PROPIETARIO
-- ============================================================
-- El último pago se determina por:
--   1) aliquot_payment_transactions.payment_date
--   2) created_at como desempate
--
-- Si no existe una transacción, se usa el último registro de
-- aliquot_payment_records y, como último recurso, el último abono directo
-- registrado en mora_payment_records.
--
-- VISTA PREVIA:
--   psql -U usuario -d base -v propietario_id='ID' -v confirmar='NO' \
--     -f backend/src/db/delete_owner_payments.sql
--
-- CONFIRMAR:
--   psql -U usuario -d base -v propietario_id='ID' -v confirmar='SI' \
--     -f backend/src/db/delete_owner_payments.sql
--
-- Con cualquier valor distinto de SI únicamente se muestra la vista previa.
-- La obligación de alícuota (aliquot_payments) no se elimina: se revierte el
-- valor pagado y se actualiza su estado.
-- ============================================================

\set ON_ERROR_STOP on

\if :{?propietario_id}
\else
  \set propietario_id ''
\endif

\if :{?confirmar}
\else
  \set confirmar 'NO'
\endif

BEGIN;

SELECT EXISTS (
  SELECT 1
  FROM condo_owners
  WHERE id = :'propietario_id'
) AS propietario_existe \gset

\if :propietario_existe
\else
  \echo 'ERROR: no existe un propietario con ese id. No se eliminó nada.'
  ROLLBACK;
  \quit
\endif

-- ============================================================
-- Identificar un solo pago: el último del propietario
-- ============================================================

CREATE TEMP TABLE _delete_target_payment (
  target_type    TEXT NOT NULL,
  transaction_id VARCHAR(36),
  record_id      VARCHAR(36),
  mora_id        VARCHAR(36),
  payment_date   DATE,
  amount         NUMERIC(12,2),
  created_at     TIMESTAMPTZ
) ON COMMIT DROP;

INSERT INTO _delete_target_payment (
  target_type, transaction_id, payment_date, amount, created_at
)
SELECT
  'TRANSACTION', tx.id, tx.payment_date, tx.amount, tx.created_at
FROM aliquot_payment_transactions tx
WHERE tx.owner_id = :'propietario_id'
ORDER BY tx.payment_date DESC NULLS LAST, tx.created_at DESC, tx.id DESC
LIMIT 1;

INSERT INTO _delete_target_payment (
  target_type, transaction_id, record_id, payment_date, amount, created_at
)
SELECT
  'PAYMENT_RECORD', pr.transaction_id, pr.id, pr.payment_date, pr.amount, pr.created_at
FROM aliquot_payment_records pr
WHERE pr.owner_id = :'propietario_id'
  AND NOT EXISTS (SELECT 1 FROM _delete_target_payment)
ORDER BY pr.payment_date DESC, pr.created_at DESC, pr.id DESC
LIMIT 1;

INSERT INTO _delete_target_payment (
  target_type, transaction_id, mora_id, payment_date, amount, created_at
)
SELECT
  'MORA_RECORD', mr.transaction_id, mr.id, mr.payment_date, mr.amount, mr.created_at
FROM mora_payment_records mr
WHERE mr.owner_id = :'propietario_id'
  AND NOT EXISTS (SELECT 1 FROM _delete_target_payment)
ORDER BY mr.payment_date DESC, mr.created_at DESC, mr.id DESC
LIMIT 1;

SELECT EXISTS (
  SELECT 1 FROM _delete_target_payment
) AS pago_encontrado \gset

\if :pago_encontrado
\else
  \echo 'No se encontraron pagos para ese propietario. No se eliminó nada.'
  ROLLBACK;
  \quit
\endif

CREATE TEMP TABLE _delete_transaction_ids ON COMMIT DROP AS
SELECT transaction_id AS id
FROM _delete_target_payment
WHERE transaction_id IS NOT NULL;

CREATE UNIQUE INDEX _delete_transaction_ids_pk
  ON _delete_transaction_ids(id);

CREATE TEMP TABLE _delete_record_ids ON COMMIT DROP AS
SELECT DISTINCT pr.id
FROM aliquot_payment_records pr
JOIN _delete_target_payment target
  ON (target.transaction_id IS NOT NULL AND pr.transaction_id = target.transaction_id)
  OR (target.record_id IS NOT NULL AND pr.id = target.record_id);

CREATE UNIQUE INDEX _delete_record_ids_pk
  ON _delete_record_ids(id);

CREATE TEMP TABLE _delete_mora_ids ON COMMIT DROP AS
SELECT DISTINCT mr.id
FROM mora_payment_records mr
JOIN _delete_target_payment target
  ON (target.transaction_id IS NOT NULL AND mr.transaction_id = target.transaction_id)
  OR (target.record_id IS NOT NULL AND mr.aliquot_payment_record_id = target.record_id)
  OR (target.mora_id IS NOT NULL AND mr.id = target.mora_id);

CREATE UNIQUE INDEX _delete_mora_ids_pk
  ON _delete_mora_ids(id);

CREATE TEMP TABLE _delete_payment_ids ON COMMIT DROP AS
SELECT DISTINCT pr.payment_id AS id
FROM aliquot_payment_records pr
WHERE pr.id IN (SELECT id FROM _delete_record_ids);

CREATE UNIQUE INDEX _delete_payment_ids_pk
  ON _delete_payment_ids(id);

CREATE TEMP TABLE _delete_request_ids ON COMMIT DROP AS
SELECT DISTINCT r.id
FROM owner_payment_requests r
WHERE r.payment_transaction_id IN (SELECT id FROM _delete_transaction_ids)
   OR r.payment_record_id IN (SELECT id FROM _delete_record_ids)
   OR r.payment_id IN (SELECT id FROM _delete_payment_ids)
   OR r.id IN (
     SELECT tx.owner_payment_request_id
     FROM aliquot_payment_transactions tx
     WHERE tx.id IN (SELECT id FROM _delete_transaction_ids)
       AND tx.owner_payment_request_id IS NOT NULL
   );

-- Saldos a favor originados por la transacción eliminada o aplicados a uno de
-- sus registros. Sus aplicaciones también se revierten.
CREATE TEMP TABLE _delete_balance_ids ON COMMIT DROP AS
SELECT DISTINCT b.id
FROM condo_owner_balances b
WHERE b.source_transaction_id IN (SELECT id FROM _delete_transaction_ids)
   OR b.id IN (
     SELECT ba.balance_id
     FROM condo_owner_balance_applications ba
     WHERE ba.payment_record_id IN (SELECT id FROM _delete_record_ids)
   );

CREATE UNIQUE INDEX _delete_balance_ids_pk
  ON _delete_balance_ids(id);

CREATE TEMP TABLE _delete_balance_application_ids ON COMMIT DROP AS
SELECT DISTINCT ba.id
FROM condo_owner_balance_applications ba
WHERE ba.balance_id IN (SELECT id FROM _delete_balance_ids)
   OR ba.payment_record_id IN (SELECT id FROM _delete_record_ids);

CREATE TEMP TABLE _delete_agreement_application_ids ON COMMIT DROP AS
SELECT DISTINCT aa.id
FROM condo_payment_agreement_applications aa
WHERE aa.transaction_id IN (SELECT id FROM _delete_transaction_ids);

CREATE TEMP TABLE _delete_initial_payment_ids ON COMMIT DROP AS
SELECT DISTINCT ipt.id
FROM condo_payment_agreement_initial_payment_transactions ipt
WHERE ipt.transaction_id IN (SELECT id FROM _delete_transaction_ids);

CREATE TEMP TABLE _delete_initial_allocation_ids ON COMMIT DROP AS
SELECT DISTINCT ipa.id
FROM condo_payment_agreement_initial_payment_allocations ipa
WHERE ipa.initial_payment_transaction_id IN (SELECT id FROM _delete_initial_payment_ids);

-- ============================================================
-- VISTA PREVIA: siempre se muestra antes de decidir
-- ============================================================

SELECT
  target_type,
  transaction_id,
  record_id,
  mora_id,
  payment_date,
  amount
FROM _delete_target_payment;

SELECT tabla, registros, accion
FROM (
  SELECT 'aliquot_payment_transactions' AS tabla,
         COUNT(*)::bigint AS registros,
         'se eliminará' AS accion
  FROM aliquot_payment_transactions
  WHERE id IN (SELECT id FROM _delete_transaction_ids)

  UNION ALL
  SELECT 'aliquot_payment_records', COUNT(*), 'se eliminará'
  FROM aliquot_payment_records
  WHERE id IN (SELECT id FROM _delete_record_ids)

  UNION ALL
  SELECT 'mora_payment_records', COUNT(*), 'se eliminará'
  FROM mora_payment_records
  WHERE id IN (SELECT id FROM _delete_mora_ids)

  UNION ALL
  SELECT 'owner_payment_requests', COUNT(*), 'se eliminará'
  FROM owner_payment_requests
  WHERE id IN (SELECT id FROM _delete_request_ids)

  UNION ALL
  SELECT 'condo_owner_balance_applications', COUNT(*), 'se eliminará y se revertirá'
  FROM condo_owner_balance_applications
  WHERE id IN (SELECT id FROM _delete_balance_application_ids)

  UNION ALL
  SELECT 'condo_owner_balances', COUNT(*), 'se eliminará'
  FROM condo_owner_balances
  WHERE id IN (SELECT id FROM _delete_balance_ids)

  UNION ALL
  SELECT 'condo_payment_agreement_balance_applications', COUNT(*), 'se eliminará y se revertirá'
  FROM condo_payment_agreement_balance_applications
  WHERE balance_id IN (SELECT id FROM _delete_balance_ids)

  UNION ALL
  SELECT 'condo_payment_agreement_applications', COUNT(*), 'se eliminará y se revertirá'
  FROM condo_payment_agreement_applications
  WHERE id IN (SELECT id FROM _delete_agreement_application_ids)

  UNION ALL
  SELECT 'condo_payment_agreement_initial_payment_allocations', COUNT(*), 'se eliminará'
  FROM condo_payment_agreement_initial_payment_allocations
  WHERE id IN (SELECT id FROM _delete_initial_allocation_ids)

  UNION ALL
  SELECT 'condo_payment_agreement_initial_payment_transactions', COUNT(*), 'se eliminará'
  FROM condo_payment_agreement_initial_payment_transactions
  WHERE id IN (SELECT id FROM _delete_initial_payment_ids)

  UNION ALL
  SELECT 'aliquot_payments', COUNT(*), 'solo se actualizará paid_amount/status'
  FROM aliquot_payments
  WHERE id IN (
    SELECT payment_id FROM aliquot_payment_records
    WHERE id IN (SELECT id FROM _delete_record_ids)
    UNION
    SELECT debt_payment_id FROM mora_payment_records
    WHERE id IN (SELECT id FROM _delete_mora_ids)
      AND debt_payment_id IS NOT NULL
  )
) AS resumen
ORDER BY tabla;

SELECT
  ap.id AS payment_id,
  ap.owner_id,
  ap.paid_amount,
  ap.status,
  ap.payment_date,
  SUM(pr.amount_for_period)::numeric AS amount_for_period_to_reverse
FROM aliquot_payments ap
JOIN aliquot_payment_records pr ON pr.payment_id = ap.id
WHERE pr.id IN (SELECT id FROM _delete_record_ids)
GROUP BY ap.id, ap.owner_id, ap.paid_amount, ap.status, ap.payment_date
ORDER BY ap.payment_date NULLS LAST, ap.id;

SELECT lower(trim(:'confirmar')) IN ('si', 'sí', 'yes', 'true') AS ejecutar \gset

\if :ejecutar
  -- Revertir lo aplicado a cuotas de alícuota por los registros eliminados.
  WITH reducciones AS (
    SELECT payment_id, SUM(amount_for_period) AS amount
    FROM aliquot_payment_records
    WHERE id IN (SELECT id FROM _delete_record_ids)
    GROUP BY payment_id
  ), datos AS (
    SELECT r.payment_id, r.amount, cep.status AS period_status
    FROM reducciones r
    JOIN aliquot_payments ap2 ON ap2.id = r.payment_id
    JOIN condo_expense_periods cep ON cep.id = ap2.period_id
  )
  UPDATE aliquot_payments ap
  SET paid_amount = GREATEST(0, ap.paid_amount - datos.amount),
      status = CASE
        WHEN GREATEST(0, ap.paid_amount - datos.amount) >=
             ap.aliquot_amount + COALESCE((
               SELECT SUM(e.amount)
               FROM aliquot_payment_extras e
               WHERE e.payment_id = ap.id
             ), 0) - 0.01 THEN 'PAID'::payment_status
        WHEN datos.period_status = 'CLOSED' THEN 'OVERDUE'::payment_status
        WHEN GREATEST(0, ap.paid_amount - datos.amount) > 0.01 THEN 'PARTIAL'::payment_status
        ELSE 'PENDING'::payment_status
      END,
      updated_at = NOW()
  FROM datos
  WHERE ap.id = datos.payment_id;

  -- Revertir pagos aplicados a mora por el pago eliminado.
  WITH reducciones AS (
    SELECT debt_payment_id AS payment_id, SUM(amount) AS amount
    FROM mora_payment_records
    WHERE id IN (SELECT id FROM _delete_mora_ids)
      AND debt_payment_id IS NOT NULL
    GROUP BY debt_payment_id
  ), datos AS (
    SELECT r.payment_id, r.amount, cep.status AS period_status
    FROM reducciones r
    JOIN aliquot_payments ap2 ON ap2.id = r.payment_id
    JOIN condo_expense_periods cep ON cep.id = ap2.period_id
  )
  UPDATE aliquot_payments ap
  SET paid_amount = GREATEST(0, ap.paid_amount - datos.amount),
      status = CASE
        WHEN GREATEST(0, ap.paid_amount - datos.amount) >=
             ap.aliquot_amount + COALESCE((
               SELECT SUM(e.amount)
               FROM aliquot_payment_extras e
               WHERE e.payment_id = ap.id
             ), 0) - 0.01 THEN 'PAID'::payment_status
        WHEN datos.period_status = 'CLOSED' THEN 'OVERDUE'::payment_status
        WHEN GREATEST(0, ap.paid_amount - datos.amount) > 0.01 THEN 'PARTIAL'::payment_status
        ELSE 'PENDING'::payment_status
      END,
      updated_at = NOW()
  FROM datos
  WHERE ap.id = datos.payment_id;

  -- Revertir el pago aplicado a cuotas de convenio.
  WITH reducciones AS (
    SELECT installment_id, SUM(amount) AS amount
    FROM condo_payment_agreement_applications
    WHERE id IN (SELECT id FROM _delete_agreement_application_ids)
    GROUP BY installment_id
  )
  UPDATE condo_payment_agreement_installments i
  SET paid_amount = GREATEST(0, i.paid_amount - reducciones.amount),
      status = CASE
        WHEN GREATEST(0, i.paid_amount - reducciones.amount) >= i.amount - 0.01 THEN 'PAID'
        WHEN GREATEST(0, i.paid_amount - reducciones.amount) > 0.01 THEN 'PARTIAL'
        ELSE 'PENDING'
      END,
      updated_at = NOW()
  FROM reducciones
  WHERE i.id = reducciones.installment_id;

  -- Si el pago generó saldo a favor, revertir sus aplicaciones y reservas.
  DELETE FROM condo_discount_configuration_reservation_applications
  WHERE reservation_id IN (
    SELECT id
    FROM condo_discount_configuration_reservations
    WHERE balance_id IN (SELECT id FROM _delete_balance_ids)
  );

  WITH reducciones AS (
    SELECT installment_id, SUM(amount) AS amount
    FROM condo_payment_agreement_balance_applications
    WHERE balance_id IN (SELECT id FROM _delete_balance_ids)
    GROUP BY installment_id
  )
  UPDATE condo_payment_agreement_installments i
  SET paid_amount = GREATEST(0, i.paid_amount - reducciones.amount),
      status = CASE
        WHEN GREATEST(0, i.paid_amount - reducciones.amount) >= i.amount - 0.01 THEN 'PAID'
        WHEN GREATEST(0, i.paid_amount - reducciones.amount) > 0.01 THEN 'PARTIAL'
        ELSE 'PENDING'
      END,
      updated_at = NOW()
  FROM reducciones
  WHERE i.id = reducciones.installment_id;

  DELETE FROM condo_payment_agreement_balance_applications
  WHERE balance_id IN (SELECT id FROM _delete_balance_ids);

  WITH aplicaciones AS (
    SELECT payment_id, SUM(amount) AS amount
    FROM condo_owner_balance_applications
    WHERE id IN (SELECT id FROM _delete_balance_application_ids)
    GROUP BY payment_id
  )
  UPDATE aliquot_payments ap
  SET paid_amount = GREATEST(0, ap.paid_amount - aplicaciones.amount),
      updated_at = NOW()
  FROM aplicaciones
  WHERE ap.id = aplicaciones.payment_id;

  -- Asegurar el estado correcto después de revertir todas las aplicaciones.
  UPDATE aliquot_payments ap
  SET status = CASE
        WHEN ap.paid_amount >= ap.aliquot_amount + COALESCE((
          SELECT SUM(e.amount)
          FROM aliquot_payment_extras e
          WHERE e.payment_id = ap.id
        ), 0) - 0.01 THEN 'PAID'::payment_status
        WHEN cep.status = 'CLOSED' THEN 'OVERDUE'::payment_status
        WHEN ap.paid_amount > 0.01 THEN 'PARTIAL'::payment_status
        ELSE 'PENDING'::payment_status
      END,
      updated_at = NOW()
  FROM condo_expense_periods cep
  WHERE cep.id = ap.period_id
    AND ap.id IN (
      SELECT payment_id
      FROM aliquot_payment_records
      WHERE id IN (SELECT id FROM _delete_record_ids)
      UNION
      SELECT debt_payment_id
      FROM mora_payment_records
      WHERE id IN (SELECT id FROM _delete_mora_ids)
        AND debt_payment_id IS NOT NULL
      UNION
      SELECT payment_id
      FROM condo_owner_balance_applications
      WHERE id IN (SELECT id FROM _delete_balance_application_ids)
    );

  DELETE FROM condo_owner_balance_applications
  WHERE id IN (SELECT id FROM _delete_balance_application_ids);

  DELETE FROM condo_discount_configuration_reservations
  WHERE balance_id IN (SELECT id FROM _delete_balance_ids);

  DELETE FROM condo_owner_balances
  WHERE id IN (SELECT id FROM _delete_balance_ids);

  DELETE FROM condo_payment_agreement_applications
  WHERE id IN (SELECT id FROM _delete_agreement_application_ids);

  DELETE FROM condo_payment_agreement_initial_payment_allocations
  WHERE id IN (SELECT id FROM _delete_initial_allocation_ids);

  DELETE FROM condo_payment_agreement_initial_payment_transactions
  WHERE id IN (SELECT id FROM _delete_initial_payment_ids);

  DELETE FROM mora_payment_records
  WHERE id IN (SELECT id FROM _delete_mora_ids);

  DELETE FROM owner_payment_requests
  WHERE id IN (SELECT id FROM _delete_request_ids);

  DELETE FROM aliquot_payment_records
  WHERE id IN (SELECT id FROM _delete_record_ids);

  -- Recalcular el acumulado de mora del propietario.
  UPDATE condo_owners o
  SET mora_amount = COALESCE((
        SELECT SUM(GREATEST(0, ap.aliquot_amount + COALESCE((
          SELECT SUM(e.amount)
          FROM aliquot_payment_extras e
          WHERE e.payment_id = ap.id
        ), 0) - ap.paid_amount))
        FROM aliquot_payments ap
        WHERE ap.owner_id = o.id
          AND ap.status IN ('OVERDUE', 'PARTIAL')
      ), 0),
      updated_at = NOW()
  WHERE o.id = :'propietario_id';

  DELETE FROM aliquot_payment_transactions tx
  WHERE tx.id IN (SELECT id FROM _delete_transaction_ids)
    AND NOT EXISTS (
      SELECT 1 FROM aliquot_payment_records pr WHERE pr.transaction_id = tx.id
    )
    AND NOT EXISTS (
      SELECT 1 FROM mora_payment_records mr WHERE mr.transaction_id = tx.id
    );

  COMMIT;
  \echo 'OK: se eliminó únicamente el último pago y se revirtieron sus aplicaciones.'
\else
  ROLLBACK;
  \echo 'VISTA PREVIA: no se eliminó nada. Use -v confirmar=SI para confirmar.'
\endif
