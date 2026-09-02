-- ============================================================
-- Migración 029 — Cabecera real de pagos de alícuotas/mora
-- Guarda una transacción recibida una sola vez y enlaza sus aplicaciones.
-- ============================================================

CREATE TABLE IF NOT EXISTS aliquot_payment_transactions (
  id                 VARCHAR(36)   NOT NULL PRIMARY KEY,
  owner_id           VARCHAR(36)   NOT NULL,
  amount             NUMERIC(10,2) NOT NULL CHECK (amount > 0),
  payment_date       DATE          NOT NULL,
  payment_method     VARCHAR(20)   NOT NULL DEFAULT 'UNKNOWN',
  proof_url          TEXT,
  proof_public_id    TEXT,
  notes              TEXT,
  source_type        VARCHAR(20)   NOT NULL DEFAULT 'MANUAL'
                       CHECK (source_type IN ('MANUAL','OCR','PROOF','BANK_MOVEMENT','OWNER_REQUEST','DIRECT_MORA','IMPORT')),
  source_reference   VARCHAR(120),
  owner_payment_request_id VARCHAR(36),
  registered_by      VARCHAR(36),
  created_by         VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by         VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_transactions_owner
    ON aliquot_payment_transactions(owner_id, payment_date DESC, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_transactions_proof
    ON aliquot_payment_transactions(proof_public_id);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_transactions_request
    ON aliquot_payment_transactions(owner_payment_request_id);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_aliquot_payment_transactions_updated_at
    BEFORE UPDATE ON aliquot_payment_transactions FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

ALTER TABLE aliquot_payment_records
  ADD COLUMN IF NOT EXISTS transaction_id VARCHAR(36);

ALTER TABLE mora_payment_records
  ADD COLUMN IF NOT EXISTS transaction_id VARCHAR(36);

ALTER TABLE owner_payment_requests
  ADD COLUMN IF NOT EXISTS payment_transaction_id VARCHAR(36);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_records_transaction
    ON aliquot_payment_records(transaction_id);
  CREATE INDEX IF NOT EXISTS idx_mora_payment_records_transaction
    ON mora_payment_records(transaction_id);
  CREATE INDEX IF NOT EXISTS idx_owner_payment_requests_transaction
    ON owner_payment_requests(payment_transaction_id);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

INSERT INTO aliquot_payment_transactions
  (id, owner_id, amount, payment_date, proof_url, proof_public_id, notes,
   source_type, source_reference, registered_by, created_by, updated_by, created_at, updated_at)
SELECT
  'tx-' || SUBSTRING(MD5(pr.id) FROM 1 FOR 33),
  pr.owner_id,
  pr.amount,
  pr.payment_date,
  pr.proof_url,
  pr.proof_public_id,
  pr.notes,
  CASE WHEN pr.source_type IN ('MANUAL','OCR','PROOF','BANK_MOVEMENT') THEN pr.source_type ELSE 'MANUAL' END,
  pr.source_reference,
  pr.registered_by,
  pr.created_by,
  pr.updated_by,
  pr.created_at,
  pr.created_at
FROM aliquot_payment_records pr
WHERE pr.transaction_id IS NULL
ON CONFLICT (id) DO NOTHING;

UPDATE aliquot_payment_records pr
SET transaction_id = 'tx-' || SUBSTRING(MD5(pr.id) FROM 1 FOR 33)
WHERE pr.transaction_id IS NULL;

UPDATE mora_payment_records mr
SET transaction_id = pr.transaction_id
FROM aliquot_payment_records pr
WHERE mr.aliquot_payment_record_id = pr.id
  AND mr.transaction_id IS NULL;

WITH direct_groups AS (
  SELECT
    'tx-' || SUBSTRING(MD5(CONCAT_WS('|',
      owner_id,
      payment_date::text,
      COALESCE(proof_public_id, ''),
      COALESCE(registered_by, ''),
      created_at::text
    )) FROM 1 FOR 33) AS transaction_id,
    owner_id,
    SUM(amount) AS amount,
    payment_date,
    proof_url,
    proof_public_id,
    STRING_AGG(notes, E'\n' ORDER BY created_at) FILTER (WHERE notes IS NOT NULL) AS notes,
    registered_by,
    MIN(created_by) AS created_by,
    MIN(updated_by) AS updated_by,
    MIN(created_at) AS created_at
  FROM mora_payment_records
  WHERE transaction_id IS NULL
    AND payment_type = 'DIRECT'
  GROUP BY owner_id, payment_date, proof_url, proof_public_id, registered_by, created_at
)
INSERT INTO aliquot_payment_transactions
  (id, owner_id, amount, payment_date, proof_url, proof_public_id, notes,
   source_type, registered_by, created_by, updated_by, created_at, updated_at)
SELECT
  transaction_id,
  owner_id,
  amount,
  payment_date,
  proof_url,
  proof_public_id,
  notes,
  'DIRECT_MORA',
  registered_by,
  created_by,
  updated_by,
  created_at,
  created_at
FROM direct_groups
ON CONFLICT (id) DO NOTHING;

UPDATE mora_payment_records mr
SET transaction_id = 'tx-' || SUBSTRING(MD5(CONCAT_WS('|',
  mr.owner_id,
  mr.payment_date::text,
  COALESCE(mr.proof_public_id, ''),
  COALESCE(mr.registered_by, ''),
  mr.created_at::text
)) FROM 1 FOR 33)
WHERE mr.transaction_id IS NULL
  AND mr.payment_type = 'DIRECT';
