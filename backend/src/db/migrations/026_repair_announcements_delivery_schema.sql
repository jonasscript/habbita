-- ============================================================
-- Migración 026 — Repara columnas de entrega y adjuntos en comunicados
-- ============================================================

ALTER TABLE announcements
  ADD COLUMN IF NOT EXISTS audience VARCHAR(20) NOT NULL DEFAULT 'EMPLOYEES',
  ADD COLUMN IF NOT EXISTS delivery_mode VARCHAR(20) NOT NULL DEFAULT 'INDIVIDUAL',
  ADD COLUMN IF NOT EXISTS single_owner_id VARCHAR(36);

CREATE INDEX IF NOT EXISTS idx_announcements_audience ON announcements(audience);

CREATE TABLE IF NOT EXISTS announcement_attachments (
  id              VARCHAR(36)  NOT NULL PRIMARY KEY,
  announcement_id VARCHAR(36)  NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  file_name       VARCHAR(255) NOT NULL,
  mime_type       VARCHAR(160) NOT NULL,
  file_size       INTEGER      NOT NULL DEFAULT 0,
  file_url        TEXT         NOT NULL,
  public_id       TEXT         NOT NULL,
  created_by      VARCHAR(36)  REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_announcement_attachments_ann ON announcement_attachments(announcement_id);
