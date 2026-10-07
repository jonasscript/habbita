-- ============================================================
-- ELIMINAR TRANSACCIONES FICTICIAS DE HISTORICAL_CLOSED_PERIOD
-- Compatible con DBeaver y PostgreSQL.
-- ============================================================

BEGIN;

-- ============================================================
-- CONFIGURACIÓN: edita únicamente estos valores
-- ============================================================
CREATE TEMP TABLE _owner_total_debt_delete_config (
  unit_number      TEXT    NOT NULL PRIMARY KEY,
  confirm_delete   BOOLEAN NOT NULL,
  source_reference TEXT    NOT NULL
) ON COMMIT DROP;

INSERT INTO _owner_total_debt_delete_config (
  unit_number,
  confirm_delete,
  source_reference
) VALUES
  ('C-10',  TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('C-11',  TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('D-31',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('E-11',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('E-12',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('E-19',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('E-22',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('E-26',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('F-2',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('F-7',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('F-14',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('F-19',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('F-23',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('F-25',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('F-28',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('G-1',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('G-13',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('G-16',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('G-17',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('I-2',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('I-4',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('I-10',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('I-13',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('J-3',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('J-4',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('J-10',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('K-6',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('K-13',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('LPF-9',  TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('LPF-13', TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('LPF-17', TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('LPF-20', TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('LPR-9',  TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('LPR-S',  TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('M-4',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('M-9',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('N-3',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('N-5',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('N-9',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('O-3',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('O-9',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('O-15',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('Q-5',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('Q-8',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('Q-10',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('Q-12',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('Q-14',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('Q-15.2', TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('Q-15.4', TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('Q-25',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('S-3',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('S-4',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('S-5',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('S-9',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('S-10.3', TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('T-1',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('T-2',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('T-3',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('T-11',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('U-7',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('U-8',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('V-4',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('V-21',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('V-22',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('V-27',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('W-4',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('W-10',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('X-5',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('X-7',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('X-9',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('X-10',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('X-12',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('Y-4',    TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('Y-10',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('Y-15',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('Z-10',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('Z-13',   TRUE, 'HISTORICAL_CLOSED_PERIOD%'),
  ('Z-16',   TRUE, 'HISTORICAL_CLOSED_PERIOD%');

-- La lista fue cargada desde el archivo adjunto y todas las filas están en TRUE.

CREATE TEMP TABLE _owner_total_debt_fake_transactions ON COMMIT DROP AS
SELECT tx.id,
       tx.owner_id,
       tx.amount,
       tx.payment_date,
       tx.source_reference
FROM aliquot_payment_transactions tx
JOIN condo_owners o ON o.id = tx.owner_id
CROSS JOIN _owner_total_debt_delete_config cfg
WHERE o.unit_number = cfg.unit_number
  AND tx.source_type = 'IMPORT'
  AND tx.is_historical = TRUE
  AND tx.source_reference LIKE cfg.source_reference;

CREATE UNIQUE INDEX _owner_total_debt_fake_transactions_pk
  ON _owner_total_debt_fake_transactions(id);

CREATE TEMP TABLE _owner_total_debt_fake_records ON COMMIT DROP AS
SELECT DISTINCT pr.id,
       tx.owner_id,
       tx.id AS transaction_id
FROM aliquot_payment_records pr
JOIN _owner_total_debt_fake_transactions tx
  ON tx.id = pr.transaction_id;

CREATE UNIQUE INDEX _owner_total_debt_fake_records_pk
  ON _owner_total_debt_fake_records(id);

-- ============================================================
-- VISTA PREVIA: se muestra siempre antes de eliminar
-- ============================================================
SELECT
  cfg.unit_number,
  cfg.confirm_delete,
  cfg.source_reference,
  o.unit_number AS owner_unit_number,
  tx.id AS transaction_id,
  tx.payment_date,
  tx.amount,
  tx.source_reference AS transaction_source_reference
FROM _owner_total_debt_fake_transactions tx
JOIN condo_owners o ON o.id = tx.owner_id
JOIN _owner_total_debt_delete_config cfg
  ON cfg.unit_number = o.unit_number
ORDER BY tx.payment_date DESC, tx.id;

SELECT tabla, registros, accion
FROM (
  SELECT 'aliquot_payment_transactions' AS tabla,
         COUNT(*)::bigint AS registros,
         CASE WHEN (SELECT BOOL_AND(confirm_delete) FROM _owner_total_debt_delete_config)
              THEN 'se eliminará'
              ELSE 'solo vista previa'
         END AS accion
  FROM _owner_total_debt_fake_transactions

  UNION ALL
  SELECT 'aliquot_payment_records',
         COUNT(*),
         CASE WHEN (SELECT BOOL_AND(confirm_delete) FROM _owner_total_debt_delete_config)
              THEN 'se eliminará'
              ELSE 'solo vista previa'
         END
  FROM _owner_total_debt_fake_records
) resumen;

-- ============================================================
-- ELIMINACIÓN: solo se ejecuta cuando confirm_delete = TRUE
-- ============================================================
DELETE FROM aliquot_payment_records pr
USING _owner_total_debt_fake_records target,
      _owner_total_debt_delete_config cfg
WHERE pr.id = target.id
  AND cfg.confirm_delete = TRUE
  AND EXISTS (
    SELECT 1
    FROM condo_owners o
    WHERE o.id = target.owner_id
      AND o.unit_number = cfg.unit_number
  );

DELETE FROM aliquot_payment_transactions tx
USING _owner_total_debt_fake_transactions target,
      _owner_total_debt_delete_config cfg
WHERE tx.id = target.id
  AND cfg.confirm_delete = TRUE
  AND EXISTS (
    SELECT 1
    FROM condo_owners o
    WHERE o.id = target.owner_id
      AND o.unit_number = cfg.unit_number
  )
  AND NOT EXISTS (
    SELECT 1
    FROM aliquot_payment_records pr
    WHERE pr.transaction_id = tx.id
  )
  AND NOT EXISTS (
    SELECT 1
    FROM mora_payment_records mr
    WHERE mr.transaction_id = tx.id
  )
  AND NOT EXISTS (
    SELECT 1
    FROM condo_owner_balances b
    WHERE b.source_transaction_id = tx.id
  )
  AND NOT EXISTS (
    SELECT 1
    FROM condo_payment_agreement_applications aa
    WHERE aa.transaction_id = tx.id
  )
  AND NOT EXISTS (
    SELECT 1
    FROM condo_payment_agreement_initial_payment_transactions ipt
    WHERE ipt.transaction_id = tx.id
  )
  AND NOT EXISTS (
    SELECT 1
    FROM owner_payment_requests opr
    WHERE opr.payment_transaction_id = tx.id
  );

-- Resultado final
SELECT
  cfg.unit_number,
  cfg.confirm_delete,
  COUNT(DISTINCT records.id) AS payment_records_identified,
  COUNT(DISTINCT target.id) AS transactions_identified,
  COUNT(DISTINCT conserved.id) AS transactions_conserved,
  CASE WHEN cfg.confirm_delete
       THEN 'Proceso ejecutado. Las alícuotas históricas permanecen.'
       ELSE 'Vista previa: no se eliminó nada. Cambia confirm_delete a TRUE para eliminar.'
       END AS result
FROM _owner_total_debt_delete_config cfg
LEFT JOIN condo_owners o
  ON o.unit_number = cfg.unit_number
LEFT JOIN _owner_total_debt_fake_transactions target
  ON target.owner_id = o.id
LEFT JOIN _owner_total_debt_fake_records records
  ON records.owner_id = o.id
LEFT JOIN aliquot_payment_transactions conserved
  ON conserved.id = target.id
GROUP BY cfg.unit_number, cfg.confirm_delete;

COMMIT;
