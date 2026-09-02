-- ============================================================
-- Migración 020 — Solicitudes de pago de propietarios
-- ============================================================

CREATE TABLE IF NOT EXISTS owner_payment_requests (
  id                 VARCHAR(36)    NOT NULL PRIMARY KEY,
  payment_id         VARCHAR(36)    NOT NULL,
  owner_id           VARCHAR(36)    NOT NULL,
  period_id          VARCHAR(36)    NOT NULL,
  amount             NUMERIC(10,2)  NOT NULL CHECK (amount > 0),
  amount_for_period  NUMERIC(10,2)  NOT NULL DEFAULT 0,
  amount_for_mora    NUMERIC(10,2)  NOT NULL DEFAULT 0,
  payment_date       DATE           NOT NULL,
  proof_url          TEXT           NOT NULL,
  proof_public_id    TEXT           NOT NULL,
  notes              TEXT,
  status             request_status NOT NULL DEFAULT 'PENDING',
  requested_by       VARCHAR(36)    REFERENCES users(id) ON DELETE SET NULL,
  reviewed_by        VARCHAR(36)    REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at        TIMESTAMPTZ,
  review_notes       TEXT,
  payment_record_id  VARCHAR(36),
  mora_record_ids    TEXT[]         NOT NULL DEFAULT ARRAY[]::TEXT[],
  created_by         VARCHAR(36)    REFERENCES users(id) ON DELETE SET NULL,
  updated_by         VARCHAR(36)    REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ    NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ    NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_owner_payment_requests_status
    ON owner_payment_requests(status, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_owner_payment_requests_payment
    ON owner_payment_requests(payment_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_owner_payment_requests_period
    ON owner_payment_requests(period_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_owner_payment_requests_owner
    ON owner_payment_requests(owner_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_owner_payment_requests_proof
    ON owner_payment_requests(proof_public_id);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_owner_payment_requests_updated_at
    BEFORE UPDATE ON owner_payment_requests FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;
