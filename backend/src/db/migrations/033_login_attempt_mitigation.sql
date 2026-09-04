-- Mitigacion de intentos de inicio de sesion.
-- Registra auditoria de login y bloqueos temporales por scope + email + IP.

CREATE TABLE IF NOT EXISTS login_attempts (
  id               VARCHAR(36)  NOT NULL PRIMARY KEY,
  scope            VARCHAR(20)  NOT NULL CHECK (scope IN ('admin', 'owner')),
  email_normalized VARCHAR(255) NOT NULL,
  ip_address       INET         NOT NULL,
  user_agent       TEXT,
  success          BOOLEAN      NOT NULL DEFAULT FALSE,
  reason           VARCHAR(60),
  request_id       VARCHAR(80),
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_login_attempts_lookup
  ON login_attempts(scope, email_normalized, ip_address, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_login_attempts_created_at
  ON login_attempts(created_at);

CREATE TABLE IF NOT EXISTS login_lockouts (
  id               VARCHAR(36)  NOT NULL PRIMARY KEY,
  scope            VARCHAR(20)  NOT NULL CHECK (scope IN ('admin', 'owner')),
  email_normalized VARCHAR(255) NOT NULL,
  ip_address       INET         NOT NULL,
  locked_until     TIMESTAMPTZ  NOT NULL,
  reason           VARCHAR(60),
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (scope, email_normalized, ip_address)
);

CREATE INDEX IF NOT EXISTS idx_login_lockouts_active
  ON login_lockouts(scope, email_normalized, ip_address, locked_until);

DO $$ BEGIN
  CREATE TRIGGER trg_login_lockouts_updated_at
    BEFORE UPDATE ON login_lockouts FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
