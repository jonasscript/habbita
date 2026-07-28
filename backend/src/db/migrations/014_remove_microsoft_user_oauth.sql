-- Migración 014 — Eliminar integración Microsoft OAuth

DROP INDEX IF EXISTS idx_users_microsoft_email;

ALTER TABLE users
  DROP COLUMN IF EXISTS microsoft_account_id,
  DROP COLUMN IF EXISTS microsoft_email,
  DROP COLUMN IF EXISTS microsoft_access_token,
  DROP COLUMN IF EXISTS microsoft_refresh_token,
  DROP COLUMN IF EXISTS microsoft_token_expires_at,
  DROP COLUMN IF EXISTS microsoft_scopes;
