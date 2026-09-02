-- ============================================================
-- Migración 022 — Comunicados enriquecidos para propietarios
-- ============================================================

ALTER TABLE announcements
  ADD COLUMN IF NOT EXISTS audience VARCHAR(20) NOT NULL DEFAULT 'EMPLOYEES',
  ADD COLUMN IF NOT EXISTS delivery_mode VARCHAR(20) NOT NULL DEFAULT 'INDIVIDUAL',
  ADD COLUMN IF NOT EXISTS single_owner_id VARCHAR(36) REFERENCES condo_owners(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_announcements_audience ON announcements(audience);
