-- ============================================================
-- Migración 013 — Tracking de envío de correos de alícuotas
-- ============================================================

ALTER TABLE aliquot_payments
  ADD COLUMN IF NOT EXISTS email_send_status VARCHAR(20) NOT NULL DEFAULT 'NOT_SENT',
  ADD COLUMN IF NOT EXISTS email_dispatch_id VARCHAR(36),
  ADD COLUMN IF NOT EXISTS email_batch_id VARCHAR(36),
  ADD COLUMN IF NOT EXISTS email_sent_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS email_last_attempt_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS email_attempt_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS email_last_error TEXT,
  ADD COLUMN IF NOT EXISTS email_sent_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS email_last_recipient VARCHAR(255);

CREATE INDEX IF NOT EXISTS idx_aliquot_payments_email_status
  ON aliquot_payments(email_send_status);

CREATE INDEX IF NOT EXISTS idx_aliquot_payments_email_batch
  ON aliquot_payments(email_batch_id);
