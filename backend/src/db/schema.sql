-- ============================================================
-- HABBITA — PostgreSQL Schema v5
-- Idempotente: seguro para bases existentes o nuevas.
-- Compatible con PostgreSQL 10+
-- Los UUIDs son generados por el backend (VARCHAR 36)
-- Ejecutar: node src/db/migrate.js
--   o bien: psql -U <user> -d <database> -f schema.sql
-- ============================================================

-- ============================================================
-- TIPOS ENUMERADOS (idempotentes)
-- ============================================================

DO $$ BEGIN CREATE TYPE contract_type AS ENUM ('INDEFINIDO','PLAZO_FIJO','OBRA_CIERTA');
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN CREATE TYPE employee_status AS ENUM ('ACTIVE','VACATION','INACTIVE');
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN CREATE TYPE period_status AS ENUM ('DRAFT','APPROVED','CLOSED');
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN CREATE TYPE request_status AS ENUM ('PENDING','APPROVED','REJECTED');
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN CREATE TYPE announcement_type AS ENUM ('INFO','URGENT','REMINDER');
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN CREATE TYPE announcement_status AS ENUM ('DRAFT','SCHEDULED','SENT');
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN CREATE TYPE loan_status AS ENUM ('ACTIVE','PAID','CANCELLED');
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN CREATE TYPE payment_status AS ENUM ('PENDING','PARTIAL','PAID','OVERDUE');
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- FUNCIÓN TRIGGER updated_at
-- ============================================================

DO $func_guard$ BEGIN
  CREATE FUNCTION set_updated_at()
  RETURNS TRIGGER AS $$
  BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
  END;
  $$ LANGUAGE plpgsql;
EXCEPTION WHEN duplicate_function THEN NULL; END $func_guard$;

-- ============================================================
-- USUARIOS
-- ============================================================

CREATE TABLE IF NOT EXISTS users (
  id         VARCHAR(36)  NOT NULL PRIMARY KEY,
  email      VARCHAR(255) NOT NULL UNIQUE,
  password   VARCHAR(255) NOT NULL,
  is_active  BOOLEAN      NOT NULL DEFAULT TRUE,
  created_by VARCHAR(36)  REFERENCES users(id) ON DELETE SET NULL,
  updated_by VARCHAR(36)  REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  CREATE TRIGGER trg_users_updated_at
    BEFORE UPDATE ON users FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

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
EXCEPTION WHEN OTHERS THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS login_security_settings (
  id                  VARCHAR(36) NOT NULL PRIMARY KEY DEFAULT 'default',
  max_failed_attempts INT         NOT NULL DEFAULT 5 CHECK (max_failed_attempts BETWEEN 1 AND 20),
  window_minutes      INT         NOT NULL DEFAULT 15 CHECK (window_minutes BETWEEN 1 AND 1440),
  lockout_minutes     INT         NOT NULL DEFAULT 15 CHECK (lockout_minutes BETWEEN 1 AND 1440),
  retention_days      INT         NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 365),
  updated_by          VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO login_security_settings (id)
VALUES ('default')
ON CONFLICT (id) DO NOTHING;

DO $$ BEGIN
  CREATE TRIGGER trg_login_security_settings_updated_at
    BEFORE UPDATE ON login_security_settings FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS api_rate_limit_settings (
  id                VARCHAR(36) NOT NULL PRIMARY KEY DEFAULT 'default',
  enabled           BOOLEAN     NOT NULL DEFAULT TRUE,
  window_minutes    INT         NOT NULL DEFAULT 15 CHECK (window_minutes BETWEEN 1 AND 1440),
  general_max       INT         NOT NULL DEFAULT 300 CHECK (general_max BETWEEN 1 AND 100000),
  auth_max          INT         NOT NULL DEFAULT 60 CHECK (auth_max BETWEEN 1 AND 100000),
  sensitive_max     INT         NOT NULL DEFAULT 60 CHECK (sensitive_max BETWEEN 1 AND 100000),
  upload_max        INT         NOT NULL DEFAULT 20 CHECK (upload_max BETWEEN 1 AND 100000),
  block_minutes     INT         NOT NULL DEFAULT 15 CHECK (block_minutes BETWEEN 1 AND 1440),
  retention_days    INT         NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 365),
  updated_by        VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO api_rate_limit_settings (id)
VALUES ('default')
ON CONFLICT (id) DO NOTHING;

DO $$ BEGIN
  CREATE TRIGGER trg_api_rate_limit_settings_updated_at
    BEFORE UPDATE ON api_rate_limit_settings FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS api_rate_limit_events (
  id                  VARCHAR(36) NOT NULL PRIMARY KEY,
  ip_address          INET        NOT NULL,
  rule                VARCHAR(20) NOT NULL CHECK (rule IN ('general', 'auth', 'sensitive', 'upload', 'manual')),
  method              VARCHAR(10),
  path                VARCHAR(500),
  request_count       INT,
  limit_value         INT,
  window_seconds      INT,
  retry_after_seconds INT,
  user_agent          TEXT,
  request_id          VARCHAR(80),
  reason              VARCHAR(80),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_api_rate_limit_events_lookup
  ON api_rate_limit_events(ip_address, rule, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_api_rate_limit_events_created_at
  ON api_rate_limit_events(created_at);

CREATE TABLE IF NOT EXISTS api_rate_limit_blocks (
  id            VARCHAR(36) NOT NULL PRIMARY KEY,
  ip_address    INET        NOT NULL,
  rule          VARCHAR(20) NOT NULL CHECK (rule IN ('general', 'auth', 'sensitive', 'upload', 'manual')),
  blocked_until TIMESTAMPTZ NOT NULL,
  reason        VARCHAR(80),
  request_count INT,
  limit_value   INT,
  path          VARCHAR(500),
  method        VARCHAR(10),
  user_agent    TEXT,
  request_id    VARCHAR(80),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (ip_address, rule)
);

CREATE INDEX IF NOT EXISTS idx_api_rate_limit_blocks_active
  ON api_rate_limit_blocks(ip_address, rule, blocked_until);

DO $$ BEGIN
  CREATE TRIGGER trg_api_rate_limit_blocks_updated_at
    BEFORE UPDATE ON api_rate_limit_blocks FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- DEPARTAMENTOS
-- ============================================================

CREATE TABLE IF NOT EXISTS departments (
  id          VARCHAR(36)  NOT NULL PRIMARY KEY,
  name        VARCHAR(100) NOT NULL UNIQUE,
  description TEXT,
  created_by  VARCHAR(36)  REFERENCES users(id) ON DELETE SET NULL,
  updated_by  VARCHAR(36)  REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ============================================================
-- EMPLEADOS
-- ============================================================

CREATE TABLE IF NOT EXISTS employees (
  id                 VARCHAR(36)     NOT NULL PRIMARY KEY,
  user_id            VARCHAR(36)     UNIQUE REFERENCES users(id) ON DELETE SET NULL,
  department_id      VARCHAR(36)     REFERENCES departments(id) ON DELETE SET NULL,
  -- Datos personales
  first_name         VARCHAR(100)    NOT NULL,
  last_name          VARCHAR(100)    NOT NULL,
  cedula             VARCHAR(20)     NOT NULL UNIQUE,
  email              VARCHAR(255)    NOT NULL UNIQUE,
  phone              VARCHAR(20),
  address            TEXT,
  birth_date         DATE,
  -- Datos laborales
  position           VARCHAR(100)    NOT NULL,
  contract_type      contract_type   NOT NULL DEFAULT 'INDEFINIDO',
  start_date         DATE            NOT NULL,
  end_date           DATE,
  base_salary        NUMERIC(10,2)   NOT NULL,
  status             employee_status NOT NULL DEFAULT 'ACTIVE',
  -- Datos IESS
  iess_affiliate     BOOLEAN         NOT NULL DEFAULT TRUE,
  iess_quirografario NUMERIC(10,2)   NOT NULL DEFAULT 0,
  iess_hipotecario   NUMERIC(10,2)   NOT NULL DEFAULT 0,
  -- Datos bancarios
  bank_name          VARCHAR(100),
  bank_account       VARCHAR(50),
  -- Foto
  photo_url          TEXT,
  photo_public_id    TEXT,
  created_by         VARCHAR(36)     REFERENCES users(id) ON DELETE SET NULL,
  updated_by         VARCHAR(36)     REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ     NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_employees_department ON employees(department_id);
  CREATE INDEX IF NOT EXISTS idx_employees_status     ON employees(status);
  CREATE INDEX IF NOT EXISTS idx_employees_cedula     ON employees(cedula);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_employees_updated_at
    BEFORE UPDATE ON employees FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- CATÁLOGO DE OBLIGACIONES LABORALES
-- ============================================================

CREATE TABLE IF NOT EXISTS obligation_catalog (
  id            VARCHAR(36)   NOT NULL PRIMARY KEY,
  code          VARCHAR(50)   NOT NULL UNIQUE,
  name          VARCHAR(100)  NOT NULL,
  description   TEXT,
  calc_type     VARCHAR(20)   NOT NULL CHECK (calc_type IN ('PERCENTAGE', 'FIXED')),
  default_value NUMERIC(10,4),
  payer         VARCHAR(20)   NOT NULL CHECK (payer IN ('EMPLOYER', 'EMPLOYEE')),
  recipient     VARCHAR(20)   NOT NULL CHECK (recipient IN ('IESS', 'EMPLOYEE', 'OTHER')),
  is_system     BOOLEAN       NOT NULL DEFAULT FALSE,
  is_active     BOOLEAN       NOT NULL DEFAULT TRUE,
  display_order INT           NOT NULL DEFAULT 0,
  payment_mode  VARCHAR(20)   NOT NULL DEFAULT 'MONTHLY'
                  CHECK (payment_mode IN ('MONTHLY', 'LUMP_SUM')),
  payment_month SMALLINT      CHECK (payment_month BETWEEN 1 AND 12),
  payment_day   SMALLINT      CHECK (payment_day BETWEEN 1 AND 31),
  created_by    VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by    VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  CREATE TRIGGER trg_obligation_catalog_updated_at
    BEFORE UPDATE ON obligation_catalog FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- OBLIGACIONES POR EMPLEADO
-- ============================================================

CREATE TABLE IF NOT EXISTS employee_obligations (
  id             VARCHAR(36)   NOT NULL PRIMARY KEY,
  employee_id    VARCHAR(36)   NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  obligation_id  VARCHAR(36)   NOT NULL REFERENCES obligation_catalog(id) ON DELETE RESTRICT,
  is_active      BOOLEAN       NOT NULL DEFAULT TRUE,
  override_value NUMERIC(10,4),
  payout_mode    VARCHAR(20)   CONSTRAINT employee_obligations_payout_mode_check
                   CHECK (payout_mode IN ('IESS', 'EMPLOYEE', 'MONTHLY')),
  prefer_monthly BOOLEAN       NOT NULL DEFAULT FALSE,
  notes          TEXT,
  created_by     VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by     VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (employee_id, obligation_id)
);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_employee_obligations_employee ON employee_obligations(employee_id);
  CREATE INDEX IF NOT EXISTS idx_employee_obligations_catalog  ON employee_obligations(obligation_id);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_employee_obligations_updated_at
    BEFORE UPDATE ON employee_obligations FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- PERÍODOS DE NÓMINA
-- ============================================================

CREATE TABLE IF NOT EXISTS payroll_periods (
  id         VARCHAR(36)   NOT NULL PRIMARY KEY,
  month      SMALLINT      NOT NULL CHECK (month BETWEEN 1 AND 12),
  year       SMALLINT      NOT NULL CHECK (year >= 2000),
  status     period_status NOT NULL DEFAULT 'DRAFT',
  created_by VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (month, year)
);

DO $$ BEGIN
  CREATE TRIGGER trg_payroll_periods_updated_at
    BEFORE UPDATE ON payroll_periods FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- DETALLE DE NÓMINA POR EMPLEADO
-- ============================================================

CREATE TABLE IF NOT EXISTS payroll_details (
  id                  VARCHAR(36)   NOT NULL PRIMARY KEY,
  period_id           VARCHAR(36)   NOT NULL REFERENCES payroll_periods(id) ON DELETE CASCADE,
  employee_id         VARCHAR(36)   NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  -- Ingresos base
  base_salary         NUMERIC(10,2) NOT NULL,
  worked_days         SMALLINT      NOT NULL DEFAULT 30,
  -- Horas extras
  overtime_supp_hours NUMERIC(5,2)  NOT NULL DEFAULT 0,  -- suplementarias +50%
  overtime_extr_hours NUMERIC(5,2)  NOT NULL DEFAULT 0,  -- extraordinarias +100%
  overtime_pay        NUMERIC(10,2) NOT NULL DEFAULT 0,
  -- Beneficios
  decimo_tercero      NUMERIC(10,2) NOT NULL DEFAULT 0,
  decimo_cuarto       NUMERIC(10,2) NOT NULL DEFAULT 0,
  fondos_reserva      NUMERIC(10,2) NOT NULL DEFAULT 0,
  fondos_payout_mode  VARCHAR(10)   NOT NULL DEFAULT 'MONTHLY'
                        CHECK (fondos_payout_mode IN ('MONTHLY', 'IESS')),
  -- Descuentos
  iess_employee       NUMERIC(10,2) NOT NULL DEFAULT 0,  -- 9.45%
  iess_employer       NUMERIC(10,2) NOT NULL DEFAULT 0,  -- 11.15%
  loan_discount       NUMERIC(10,2) NOT NULL DEFAULT 0,
  iess_loans          NUMERIC(10,2) NOT NULL DEFAULT 0,  -- quirografario + hipotecario
  other_discounts     NUMERIC(10,2) NOT NULL DEFAULT 0,
  -- Totales
  gross_pay           NUMERIC(10,2) NOT NULL DEFAULT 0,
  net_pay             NUMERIC(10,2) NOT NULL DEFAULT 0,
  -- Notas
  notes               TEXT,
  created_by          VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by          VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (period_id, employee_id)
);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_payroll_details_period   ON payroll_details(period_id);
  CREATE INDEX IF NOT EXISTS idx_payroll_details_employee ON payroll_details(employee_id);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_payroll_details_updated_at
    BEFORE UPDATE ON payroll_details FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- HISTORIAL DE PAGOS DE OBLIGACIONES POR NÓMINA
-- ============================================================

CREATE TABLE IF NOT EXISTS obligation_payment_records (
  id                 VARCHAR(36)   NOT NULL PRIMARY KEY,
  employee_id        VARCHAR(36)   NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  obligation_id      VARCHAR(36)   NOT NULL REFERENCES obligation_catalog(id),
  payroll_period_id  VARCHAR(36)   NOT NULL REFERENCES payroll_periods(id) ON DELETE CASCADE,
  period_month       SMALLINT      NOT NULL,
  period_year        SMALLINT      NOT NULL,
  installment_num    SMALLINT      NOT NULL,
  total_installments SMALLINT      NOT NULL DEFAULT 12,
  amount             NUMERIC(10,2) NOT NULL,
  created_by         VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by         VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (employee_id, obligation_id, payroll_period_id)
);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_obl_pmt_records_employee ON obligation_payment_records(employee_id);
  CREATE INDEX IF NOT EXISTS idx_obl_pmt_records_period   ON obligation_payment_records(payroll_period_id);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- SALDO DE VACACIONES
-- ============================================================

CREATE TABLE IF NOT EXISTS vacation_balances (
  id                VARCHAR(36)  NOT NULL PRIMARY KEY,
  employee_id       VARCHAR(36)  NOT NULL UNIQUE REFERENCES employees(id) ON DELETE CASCADE,
  available_days    NUMERIC(5,2) NOT NULL DEFAULT 0,
  used_days         NUMERIC(5,2) NOT NULL DEFAULT 0,
  accrued_days      NUMERIC(5,2) NOT NULL DEFAULT 0,
  last_accrual_date DATE,
  created_by        VARCHAR(36)  REFERENCES users(id) ON DELETE SET NULL,
  updated_by        VARCHAR(36)  REFERENCES users(id) ON DELETE SET NULL,
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ============================================================
-- SOLICITUDES DE VACACIONES
-- ============================================================

CREATE TABLE IF NOT EXISTS vacation_requests (
  id             VARCHAR(36)    NOT NULL PRIMARY KEY,
  employee_id    VARCHAR(36)    NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  start_date     DATE           NOT NULL,
  end_date       DATE           NOT NULL,
  days_requested NUMERIC(5,2)   NOT NULL,
  status         request_status NOT NULL DEFAULT 'PENDING',
  reason         TEXT,
  reviewed_by    VARCHAR(36)    REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at    TIMESTAMPTZ,
  review_notes   TEXT,
  created_by     VARCHAR(36)    REFERENCES users(id) ON DELETE SET NULL,
  updated_by     VARCHAR(36)    REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ    NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ    NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_vacation_requests_employee ON vacation_requests(employee_id);
  CREATE INDEX IF NOT EXISTS idx_vacation_requests_status   ON vacation_requests(status);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_vacation_requests_updated_at
    BEFORE UPDATE ON vacation_requests FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- REGLAS DE REEMPLAZO POR VACACIONES
-- ============================================================

CREATE TABLE IF NOT EXISTS vacation_replacement_rules (
  id                      VARCHAR(36)  NOT NULL PRIMARY KEY,
  vacation_request_id     VARCHAR(36)  NOT NULL REFERENCES vacation_requests(id) ON DELETE CASCADE,
  absent_employee_id      VARCHAR(36)  NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  replacement_employee_id VARCHAR(36)  NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  shift_roles             VARCHAR(20)[] NOT NULL DEFAULT ARRAY['morning','afternoon','night']::VARCHAR(20)[],
  include_workdays        BOOLEAN      NOT NULL DEFAULT TRUE,
  include_weekends        BOOLEAN      NOT NULL DEFAULT TRUE,
  include_holidays        BOOLEAN      NOT NULL DEFAULT TRUE,
  created_by              VARCHAR(36)  REFERENCES users(id) ON DELETE SET NULL,
  updated_by              VARCHAR(36)  REFERENCES users(id) ON DELETE SET NULL,
  created_at              TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CHECK (absent_employee_id <> replacement_employee_id),
  CHECK (array_length(shift_roles, 1) > 0)
);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_vacation_replacement_rules_request ON vacation_replacement_rules(vacation_request_id);
  CREATE INDEX IF NOT EXISTS idx_vacation_replacement_rules_absent ON vacation_replacement_rules(absent_employee_id);
  CREATE INDEX IF NOT EXISTS idx_vacation_replacement_rules_replacement ON vacation_replacement_rules(replacement_employee_id);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_vacation_replacement_rules_updated_at
    BEFORE UPDATE ON vacation_replacement_rules FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- PLANTILLAS DE TURNO
-- ============================================================

CREATE TABLE IF NOT EXISTS shift_templates (
  id         VARCHAR(36)  NOT NULL PRIMARY KEY,
  name       VARCHAR(100) NOT NULL UNIQUE,
  start_time TIME         NOT NULL,
  end_time   TIME         NOT NULL,
  color      VARCHAR(20)  NOT NULL DEFAULT '#3B82F6',
  is_active  BOOLEAN      NOT NULL DEFAULT TRUE,
  created_by VARCHAR(36)  REFERENCES users(id) ON DELETE SET NULL,
  updated_by VARCHAR(36)  REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- Plantillas base para la rotación de guardias. Los nombres existentes no se
-- reemplazan, por lo que es seguro ejecutar el schema en instalaciones activas.
DO $$
BEGIN
  UPDATE shift_templates
     SET start_time = '07:00', end_time = '15:00', color = '#22C55E', is_active = TRUE
   WHERE id = 'system-shift-diurno' OR lower(name) IN ('mañana', 'manana', 'diurno');
  IF NOT EXISTS (
    SELECT 1 FROM shift_templates
     WHERE id = 'system-shift-diurno' OR lower(name) IN ('mañana', 'manana', 'diurno')
  ) THEN
    INSERT INTO shift_templates (id, name, start_time, end_time, color)
    VALUES ('system-shift-diurno', 'Mañana', '07:00', '15:00', '#22C55E');
  END IF;

  UPDATE shift_templates
     SET start_time = '15:00', end_time = '21:00', color = '#F59E0B', is_active = TRUE
   WHERE id = 'system-shift-vespertino' OR lower(name) IN ('tarde', 'vespertino');
  IF NOT EXISTS (
    SELECT 1 FROM shift_templates
     WHERE id = 'system-shift-vespertino' OR lower(name) IN ('tarde', 'vespertino')
  ) THEN
    INSERT INTO shift_templates (id, name, start_time, end_time, color)
    VALUES ('system-shift-vespertino', 'Tarde', '15:00', '21:00', '#F59E0B');
  END IF;

  UPDATE shift_templates
     SET start_time = '21:00', end_time = '07:00', color = '#6366F1', is_active = TRUE
   WHERE id = 'system-shift-nocturno' OR lower(name) IN ('noche', 'nocturno');
  IF NOT EXISTS (
    SELECT 1 FROM shift_templates
     WHERE id = 'system-shift-nocturno' OR lower(name) IN ('noche', 'nocturno')
  ) THEN
    INSERT INTO shift_templates (id, name, start_time, end_time, color)
    VALUES ('system-shift-nocturno', 'Noche', '21:00', '07:00', '#6366F1');
  END IF;

  INSERT INTO shift_templates (id, name, start_time, end_time, color)
  VALUES ('system-shift-descanso', 'Descanso', '00:00', '00:00', '#64748B')
  ON CONFLICT (name) DO NOTHING;
END $$;

-- ============================================================
-- ASIGNACIONES DE TURNO
-- ============================================================

CREATE TABLE IF NOT EXISTS shift_assignments (
  id                VARCHAR(36)  NOT NULL PRIMARY KEY,
  employee_id       VARCHAR(36)  NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  shift_template_id VARCHAR(36)  NOT NULL REFERENCES shift_templates(id) ON DELETE CASCADE,
  date              DATE         NOT NULL,
  notes             TEXT,
  created_by        VARCHAR(36)  REFERENCES users(id) ON DELETE SET NULL,
  updated_by        VARCHAR(36)  REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (employee_id, date)
);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_shift_assignments_employee ON shift_assignments(employee_id);
  CREATE INDEX IF NOT EXISTS idx_shift_assignments_date     ON shift_assignments(date);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- PRÉSTAMOS
-- ============================================================

CREATE TABLE IF NOT EXISTS loans (
  id               VARCHAR(36)   NOT NULL PRIMARY KEY,
  employee_id      VARCHAR(36)   NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  amount           NUMERIC(10,2) NOT NULL,
  monthly_discount NUMERIC(10,2) NOT NULL,
  balance          NUMERIC(10,2) NOT NULL,
  status           loan_status   NOT NULL DEFAULT 'ACTIVE',
  start_date       DATE          NOT NULL,
  notes            TEXT,
  created_by       VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by       VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_loans_employee ON loans(employee_id);
  CREATE INDEX IF NOT EXISTS idx_loans_status   ON loans(status);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_loans_updated_at
    BEFORE UPDATE ON loans FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- COMUNICADOS / ANUNCIOS
-- ============================================================

CREATE TABLE IF NOT EXISTS announcements (
  id           VARCHAR(36)         NOT NULL PRIMARY KEY,
  title        VARCHAR(255)        NOT NULL,
  body         TEXT                NOT NULL,
  type         announcement_type   NOT NULL DEFAULT 'INFO',
  status       announcement_status NOT NULL DEFAULT 'DRAFT',
  send_email   BOOLEAN             NOT NULL DEFAULT FALSE,
  target_all   BOOLEAN             NOT NULL DEFAULT TRUE,
  audience     VARCHAR(20)         NOT NULL DEFAULT 'EMPLOYEES',
  delivery_mode VARCHAR(20)        NOT NULL DEFAULT 'INDIVIDUAL',
  single_owner_id VARCHAR(36),
  scheduled_at TIMESTAMPTZ,
  sent_at      TIMESTAMPTZ,
  created_by   VARCHAR(36)         REFERENCES users(id) ON DELETE SET NULL,
  updated_by   VARCHAR(36)         REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ         NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ         NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  ALTER TABLE announcements ADD COLUMN IF NOT EXISTS audience VARCHAR(20) NOT NULL DEFAULT 'EMPLOYEES';
  ALTER TABLE announcements ADD COLUMN IF NOT EXISTS delivery_mode VARCHAR(20) NOT NULL DEFAULT 'INDIVIDUAL';
  ALTER TABLE announcements ADD COLUMN IF NOT EXISTS single_owner_id VARCHAR(36);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- Destinatarios específicos (cuando target_all = false)
CREATE TABLE IF NOT EXISTS announcement_recipients (
  id              VARCHAR(36) NOT NULL PRIMARY KEY,
  announcement_id VARCHAR(36) NOT NULL REFERENCES announcements(id) ON DELETE CASCADE,
  employee_id     VARCHAR(36) NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  created_by      VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  updated_by      VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (announcement_id, employee_id)
);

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

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_announcements_status    ON announcements(status);
  CREATE INDEX IF NOT EXISTS idx_announcements_scheduled ON announcements(scheduled_at) WHERE status = 'SCHEDULED';
  CREATE INDEX IF NOT EXISTS idx_announcement_attachments_ann ON announcement_attachments(announcement_id);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_announcements_updated_at
    BEFORE UPDATE ON announcements FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- CONDOMINIO — CONFIGURACIÓN
-- ============================================================

CREATE TABLE IF NOT EXISTS condo_config (
  id                VARCHAR(36)   NOT NULL PRIMARY KEY,
  name              VARCHAR(200)  NOT NULL DEFAULT 'Condominio',
  legal_name        VARCHAR(255),
  logo_url          TEXT,
  logo_public_id    TEXT,
  admin_email       VARCHAR(255),
  operation_start_date DATE,
  module_label      VARCHAR(80)   NOT NULL DEFAULT 'Condominio',
  unit_label        VARCHAR(80)   NOT NULL DEFAULT 'Unidad',
  unit_label_short  VARCHAR(30)   NOT NULL DEFAULT 'Unid.',
  unit_placeholder  VARCHAR(120)  NOT NULL DEFAULT 'Ej: 101, A-3',
  fixed_maintenance NUMERIC(10,2) NOT NULL DEFAULT 0,
  fixed_security    NUMERIC(10,2) NOT NULL DEFAULT 0,
  fixed_cleaning    NUMERIC(10,2) NOT NULL DEFAULT 0,
  fixed_other       NUMERIC(10,2) NOT NULL DEFAULT 0,
  billing_mode           VARCHAR(30)   NOT NULL DEFAULT 'EXPENSE_PERCENTAGE'
                           CHECK (billing_mode IN ('EXPENSE_PERCENTAGE','FIXED_FEE')),
  default_fixed_fee      NUMERIC(10,2) NOT NULL DEFAULT 0,
  mora_enabled           BOOLEAN       NOT NULL DEFAULT TRUE,
  mora_rate              NUMERIC(5,4)  NOT NULL DEFAULT 0.02,  -- porcentaje mensual (ej: 0.02 = 2%)
  mora_grace_days        SMALLINT      NOT NULL DEFAULT 5,
  capital_reserve_pct    NUMERIC(5,2)  NOT NULL DEFAULT 0,    -- % del total de gastos para fondo de capital
  capital_reserve_type   VARCHAR(10)   NOT NULL DEFAULT 'PERCENTAGE'
                           CHECK (capital_reserve_type IN ('PERCENTAGE','FIXED')),
  bad_debt_pct           NUMERIC(5,2)  NOT NULL DEFAULT 0,    -- % del total de gastos para prov. incobrables
  bad_debt_type          VARCHAR(10)   NOT NULL DEFAULT 'PERCENTAGE'
                           CHECK (bad_debt_type IN ('PERCENTAGE','FIXED')),
  created_by             VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by             VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  ALTER TABLE condo_config ADD COLUMN IF NOT EXISTS legal_name VARCHAR(255);
  ALTER TABLE condo_config ADD COLUMN IF NOT EXISTS logo_url TEXT;
  ALTER TABLE condo_config ADD COLUMN IF NOT EXISTS logo_public_id TEXT;
  ALTER TABLE condo_config ADD COLUMN IF NOT EXISTS operation_start_date DATE;
  ALTER TABLE condo_config ADD COLUMN IF NOT EXISTS module_label VARCHAR(80) NOT NULL DEFAULT 'Condominio';
  ALTER TABLE condo_config ADD COLUMN IF NOT EXISTS unit_label VARCHAR(80) NOT NULL DEFAULT 'Unidad';
  ALTER TABLE condo_config ADD COLUMN IF NOT EXISTS unit_label_short VARCHAR(30) NOT NULL DEFAULT 'Unid.';
  ALTER TABLE condo_config ADD COLUMN IF NOT EXISTS unit_placeholder VARCHAR(120) NOT NULL DEFAULT 'Ej: 101, A-3';
  ALTER TABLE condo_config ADD COLUMN IF NOT EXISTS billing_mode VARCHAR(30) NOT NULL DEFAULT 'EXPENSE_PERCENTAGE'
    CHECK (billing_mode IN ('EXPENSE_PERCENTAGE','FIXED_FEE'));
  ALTER TABLE condo_config ADD COLUMN IF NOT EXISTS default_fixed_fee NUMERIC(10,2) NOT NULL DEFAULT 0;
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_condo_config_updated_at
    BEFORE UPDATE ON condo_config FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- CONDOMINIO — CO-PROPIETARIOS
-- ============================================================

CREATE TABLE IF NOT EXISTS condo_owners (
  id                VARCHAR(36)   NOT NULL PRIMARY KEY,
  name              VARCHAR(200)  NOT NULL,
  document_number   VARCHAR(20),
  email             VARCHAR(255),
  phone             VARCHAR(30),
  unit_number       VARCHAR(20)   NOT NULL UNIQUE,
  unit_label_override VARCHAR(80),
  participation_pct NUMERIC(6,4)  NOT NULL DEFAULT 0,   -- ej: 10.5000 = 10.5%
  fixed_fee_override NUMERIC(10,2),
  fixed_fee_notes    TEXT,
  mora_amount       NUMERIC(10,2) NOT NULL DEFAULT 0,
  user_id           VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  is_active         BOOLEAN       NOT NULL DEFAULT TRUE,
  created_by        VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by        VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  ALTER TABLE condo_owners ADD COLUMN IF NOT EXISTS document_number VARCHAR(20);
  ALTER TABLE condo_owners ADD COLUMN IF NOT EXISTS unit_label_override VARCHAR(80);
  ALTER TABLE condo_owners ADD COLUMN IF NOT EXISTS fixed_fee_override NUMERIC(10,2);
  ALTER TABLE condo_owners ADD COLUMN IF NOT EXISTS fixed_fee_notes TEXT;
  ALTER TABLE condo_owners ADD COLUMN IF NOT EXISTS user_id VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL;
EXCEPTION WHEN OTHERS THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS idx_condo_owners_document_number
  ON condo_owners(document_number);
CREATE INDEX IF NOT EXISTS idx_condo_owners_active_unit_number
  ON condo_owners(unit_number)
  WHERE is_active = TRUE;

DO $$ BEGIN
  CREATE TRIGGER trg_condo_owners_updated_at
    BEFORE UPDATE ON condo_owners FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS owner_user_links (
  user_id    VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  owner_id   VARCHAR(36) NOT NULL REFERENCES condo_owners(id) ON DELETE CASCADE,
  is_primary BOOLEAN     NOT NULL DEFAULT FALSE,
  created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, owner_id)
);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_owner_user_links_owner ON owner_user_links(owner_id);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_owner_user_links_updated_at
    BEFORE UPDATE ON owner_user_links FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

INSERT INTO owner_user_links (user_id, owner_id, is_primary)
SELECT user_id::varchar(36), id::varchar(36), TRUE
FROM condo_owners
WHERE user_id IS NOT NULL
ON CONFLICT (user_id, owner_id) DO NOTHING;

-- ============================================================
-- CONDOMINIO — PERÍODOS DE GASTO
-- ============================================================

CREATE TABLE IF NOT EXISTS condo_expense_periods (
  id                VARCHAR(36)   NOT NULL PRIMARY KEY,
  month             SMALLINT      NOT NULL CHECK (month BETWEEN 1 AND 12),
  year              SMALLINT      NOT NULL CHECK (year >= 2000),
  period_type       VARCHAR(20)   NOT NULL DEFAULT 'REGULAR'
                     CHECK (period_type IN ('REGULAR','EXTRAORDINARY')),
  period_concept    VARCHAR(200)  NOT NULL DEFAULT 'Gastos Comunes (Alicuota Ordinaria)',
  fixed_maintenance NUMERIC(10,2) NOT NULL DEFAULT 0,
  fixed_security    NUMERIC(10,2) NOT NULL DEFAULT 0,
  fixed_cleaning    NUMERIC(10,2) NOT NULL DEFAULT 0,
  fixed_other       NUMERIC(10,2) NOT NULL DEFAULT 0,
  variable_expenses  NUMERIC(10,2) NOT NULL DEFAULT 0,
  variable_notes     TEXT,
  total_expenses     NUMERIC(10,2) NOT NULL DEFAULT 0,
  capital_reserve    NUMERIC(10,2) NOT NULL DEFAULT 0,    -- snapshot: fondo de capital del período
  bad_debt_provision NUMERIC(10,2) NOT NULL DEFAULT 0,    -- snapshot: provisión incobrables del período
  total_provisions   NUMERIC(10,2) NOT NULL DEFAULT 0,    -- capital_reserve + bad_debt_provision
  grand_total        NUMERIC(10,2) NOT NULL DEFAULT 0,    -- total_expenses + total_provisions
  billing_mode       VARCHAR(30)   NOT NULL DEFAULT 'EXPENSE_PERCENTAGE'
                       CHECK (billing_mode IN ('EXPENSE_PERCENTAGE','FIXED_FEE')),
  default_fixed_fee  NUMERIC(10,2) NOT NULL DEFAULT 0,
  status             period_status NOT NULL DEFAULT 'DRAFT',
  data_origin        VARCHAR(20)   NOT NULL DEFAULT 'NUBBIK'
                       CHECK (data_origin IN ('LEGACY','NUBBIK')),
  notes             TEXT,
  generated_at      TIMESTAMPTZ,
  closed_at         TIMESTAMPTZ,
  created_by        VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by        VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (month, year, period_type, period_concept)
);

DO $$ BEGIN
  ALTER TABLE condo_expense_periods ADD COLUMN IF NOT EXISTS period_type VARCHAR(20) NOT NULL DEFAULT 'REGULAR'
    CHECK (period_type IN ('REGULAR','EXTRAORDINARY'));
  ALTER TABLE condo_expense_periods ADD COLUMN IF NOT EXISTS period_concept VARCHAR(200) NOT NULL DEFAULT 'Gastos Comunes (Alicuota Ordinaria)';
  ALTER TABLE condo_expense_periods ADD COLUMN IF NOT EXISTS billing_mode VARCHAR(30) NOT NULL DEFAULT 'EXPENSE_PERCENTAGE'
    CHECK (billing_mode IN ('EXPENSE_PERCENTAGE','FIXED_FEE'));
  ALTER TABLE condo_expense_periods ADD COLUMN IF NOT EXISTS default_fixed_fee NUMERIC(10,2) NOT NULL DEFAULT 0;
  ALTER TABLE condo_expense_periods ADD COLUMN IF NOT EXISTS data_origin VARCHAR(20) NOT NULL DEFAULT 'NUBBIK'
    CHECK (data_origin IN ('LEGACY','NUBBIK'));
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE condo_expense_periods DROP CONSTRAINT IF EXISTS condo_expense_periods_month_year_key;
  ALTER TABLE condo_expense_periods DROP CONSTRAINT IF EXISTS condo_expense_periods_month_year_type_key;
  ALTER TABLE condo_expense_periods DROP CONSTRAINT IF EXISTS condo_expense_periods_month_year_type_concept_key;
  ALTER TABLE condo_expense_periods
    ADD CONSTRAINT condo_expense_periods_month_year_type_concept_key UNIQUE (month, year, period_type, period_concept);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_condo_expense_periods_data_origin ON condo_expense_periods(data_origin);
  CREATE INDEX IF NOT EXISTS idx_condo_expense_periods_list_order
    ON condo_expense_periods(year DESC, month DESC, period_type ASC);
  CREATE INDEX IF NOT EXISTS idx_condo_expense_periods_aprovic_import
    ON condo_expense_periods(year ASC, month ASC, period_type ASC, period_concept ASC)
    WHERE billing_mode = 'FIXED_FEE'
      AND default_fixed_fee > 0
      AND notes LIKE 'Importación APROVIC%';
  CREATE TRIGGER trg_condo_expense_periods_updated_at
    BEFORE UPDATE ON condo_expense_periods FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- CONDOMINIO — SNAPSHOT DE CUOTAS FIJAS POR PERÍODO
-- ============================================================

CREATE TABLE IF NOT EXISTS condo_period_fixed_fees (
  id          VARCHAR(36)   NOT NULL PRIMARY KEY,
  period_id   VARCHAR(36)   NOT NULL REFERENCES condo_expense_periods(id) ON DELETE CASCADE,
  owner_id    VARCHAR(36)   NOT NULL REFERENCES condo_owners(id) ON DELETE CASCADE,
  amount      NUMERIC(10,2) NOT NULL CHECK (amount >= 0),
  source      VARCHAR(20)   NOT NULL DEFAULT 'DEFAULT'
                CHECK (source IN ('DEFAULT','OWNER_OVERRIDE','PERIOD_OVERRIDE')),
  notes       TEXT,
  created_by  VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by  VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (period_id, owner_id)
);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_condo_period_fixed_fees_period ON condo_period_fixed_fees(period_id);
  CREATE INDEX IF NOT EXISTS idx_condo_period_fixed_fees_period_amount
    ON condo_period_fixed_fees(period_id, amount);
  CREATE INDEX IF NOT EXISTS idx_condo_period_fixed_fees_owner ON condo_period_fixed_fees(owner_id);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_condo_period_fixed_fees_updated_at
    BEFORE UPDATE ON condo_period_fixed_fees FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- CONDOMINIO — PAGOS DE ALÍCUOTA
-- ============================================================

CREATE TABLE IF NOT EXISTS aliquot_payments (
  id                VARCHAR(36)    NOT NULL PRIMARY KEY,
  period_id         VARCHAR(36)    NOT NULL REFERENCES condo_expense_periods(id) ON DELETE CASCADE,
  owner_id          VARCHAR(36)    NOT NULL REFERENCES condo_owners(id) ON DELETE CASCADE,
  aliquot_amount    NUMERIC(10,2)  NOT NULL,
  mora_at_billing   NUMERIC(10,2)  NOT NULL DEFAULT 0,
  paid_amount       NUMERIC(10,2)  NOT NULL DEFAULT 0,
  payment_date      DATE,
  status            payment_status NOT NULL DEFAULT 'PENDING',
  proof_url         TEXT,
  proof_public_id   TEXT,
  proof_uploaded_at TIMESTAMPTZ,
  notes             TEXT,
  data_origin       VARCHAR(20)    NOT NULL DEFAULT 'NUBBIK'
                       CHECK (data_origin IN ('LEGACY','NUBBIK')),
  is_historical     BOOLEAN       NOT NULL DEFAULT FALSE,
  email_send_status VARCHAR(20)    NOT NULL DEFAULT 'NOT_SENT',
  email_dispatch_id VARCHAR(36),
  email_batch_id    VARCHAR(36),
  email_sent_at     TIMESTAMPTZ,
  email_last_attempt_at TIMESTAMPTZ,
  email_attempt_count INTEGER      NOT NULL DEFAULT 0,
  email_last_error  TEXT,
  email_sent_by     VARCHAR(36)    REFERENCES users(id) ON DELETE SET NULL,
  email_last_recipient VARCHAR(255),
  registered_by     VARCHAR(36)    REFERENCES users(id) ON DELETE SET NULL,
  created_by        VARCHAR(36)    REFERENCES users(id) ON DELETE SET NULL,
  updated_by        VARCHAR(36)    REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ    NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ    NOT NULL DEFAULT NOW(),
  UNIQUE (period_id, owner_id)
);

-- Pagos adelantados. La versión incremental está en 045_advance_payments.sql.
CREATE TABLE IF NOT EXISTS condo_advance_payments (
  id VARCHAR(36) PRIMARY KEY, owner_id VARCHAR(36) NOT NULL REFERENCES condo_owners(id) ON DELETE RESTRICT,
  payment_date DATE NOT NULL, periods_total INTEGER NOT NULL CHECK (periods_total > 0), periods_used INTEGER NOT NULL DEFAULT 0 CHECK (periods_used BETWEEN 0 AND periods_total),
  base_amount NUMERIC(12,2) NOT NULL CHECK (base_amount > 0), gross_amount NUMERIC(12,2) NOT NULL CHECK (gross_amount > 0),
  discount_type VARCHAR(20) NOT NULL DEFAULT 'NONE' CHECK (discount_type IN ('NONE','PERCENTAGE','FIXED')), discount_value NUMERIC(12,4) NOT NULL DEFAULT 0,
  discount_total NUMERIC(12,2) NOT NULL DEFAULT 0, final_amount NUMERIC(12,2) NOT NULL, available_amount NUMERIC(12,2) NOT NULL,
  proof_url TEXT, proof_public_id TEXT, source_reference VARCHAR(120), notes TEXT,
  status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PARTIALLY_USED','CONSUMED','CANCELLED')),
  registered_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL, created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL, updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (discount_total <= base_amount), CHECK (final_amount = gross_amount - discount_total), CHECK (available_amount >= 0)
);
CREATE TABLE IF NOT EXISTS condo_advance_payment_details (
  id VARCHAR(36) PRIMARY KEY, advance_payment_id VARCHAR(36) NOT NULL REFERENCES condo_advance_payments(id) ON DELETE RESTRICT,
  payment_id VARCHAR(36) NOT NULL REFERENCES aliquot_payments(id) ON DELETE RESTRICT, period_id VARCHAR(36) NOT NULL REFERENCES condo_expense_periods(id) ON DELETE RESTRICT,
  original_amount NUMERIC(12,2) NOT NULL, discount_amount NUMERIC(12,2) NOT NULL DEFAULT 0, covered_amount NUMERIC(12,2) NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), status VARCHAR(20) NOT NULL DEFAULT 'COVERED' CHECK (status IN ('COVERED','REVERSED')),
  created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL, updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(payment_id), UNIQUE(advance_payment_id, period_id), CHECK (discount_amount <= original_amount), CHECK (covered_amount = original_amount - discount_amount)
);
ALTER TABLE aliquot_payments ADD COLUMN IF NOT EXISTS paid_by_advance BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE aliquot_payments ADD COLUMN IF NOT EXISTS advance_payment_id VARCHAR(36) REFERENCES condo_advance_payments(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_advance_payments_owner_status ON condo_advance_payments(owner_id, status, payment_date DESC);
CREATE INDEX IF NOT EXISTS idx_advance_payment_details_advance ON condo_advance_payment_details(advance_payment_id);
CREATE INDEX IF NOT EXISTS idx_aliquot_payments_advance ON aliquot_payments(advance_payment_id) WHERE paid_by_advance = TRUE;
DO $$ BEGIN
  CREATE TRIGGER trg_condo_advance_payments_updated_at BEFORE UPDATE ON condo_advance_payments FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
  CREATE TRIGGER trg_condo_advance_payment_details_updated_at BEFORE UPDATE ON condo_advance_payment_details FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Configuración de descuentos respaldada por saldo a favor (migración 047).
CREATE TABLE IF NOT EXISTS condo_discount_configurations (
  id VARCHAR(36) PRIMARY KEY, owner_id VARCHAR(36) NOT NULL REFERENCES condo_owners(id) ON DELETE RESTRICT,
  periods_total INTEGER NOT NULL CHECK (periods_total > 0), periods_used INTEGER NOT NULL DEFAULT 0 CHECK (periods_used BETWEEN 0 AND periods_total),
  base_amount NUMERIC(12,2) NOT NULL CHECK (base_amount > 0), gross_amount NUMERIC(12,2) NOT NULL CHECK (gross_amount > 0),
  discount_type VARCHAR(20) NOT NULL DEFAULT 'NONE' CHECK (discount_type IN ('NONE','PERCENTAGE','FIXED')), discount_value NUMERIC(12,4) NOT NULL DEFAULT 0,
  discount_total NUMERIC(12,2) NOT NULL DEFAULT 0, reserved_amount NUMERIC(12,2) NOT NULL, available_reserved_amount NUMERIC(12,2) NOT NULL,
  notes TEXT, status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PARTIALLY_USED','CONSUMED','CANCELLED')),
  created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL, updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (discount_total <= base_amount), CHECK (reserved_amount = gross_amount - discount_total), CHECK (available_reserved_amount BETWEEN 0 AND reserved_amount)
);
CREATE TABLE IF NOT EXISTS condo_discount_configuration_details (
  id VARCHAR(36) PRIMARY KEY, configuration_id VARCHAR(36) NOT NULL REFERENCES condo_discount_configurations(id) ON DELETE RESTRICT,
  payment_id VARCHAR(36) NOT NULL REFERENCES aliquot_payments(id) ON DELETE RESTRICT, period_id VARCHAR(36) NOT NULL REFERENCES condo_expense_periods(id) ON DELETE RESTRICT,
  original_amount NUMERIC(12,2) NOT NULL, discount_amount NUMERIC(12,2) NOT NULL DEFAULT 0, covered_amount NUMERIC(12,2) NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), status VARCHAR(20) NOT NULL DEFAULT 'COVERED' CHECK (status IN ('COVERED','REVERSED')),
  created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL, updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(payment_id), UNIQUE(configuration_id,period_id), CHECK (discount_amount <= original_amount)
);
ALTER TABLE aliquot_payments ADD COLUMN IF NOT EXISTS paid_by_discount_configuration BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE aliquot_payments ADD COLUMN IF NOT EXISTS discount_configuration_id VARCHAR(36) REFERENCES condo_discount_configurations(id) ON DELETE SET NULL;
ALTER TABLE aliquot_payments ADD COLUMN IF NOT EXISTS is_historical BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS idx_discount_configurations_owner_status ON condo_discount_configurations(owner_id,status,created_at);
CREATE INDEX IF NOT EXISTS idx_discount_configuration_details_config ON condo_discount_configuration_details(configuration_id,applied_at DESC);
CREATE INDEX IF NOT EXISTS idx_aliquot_payments_discount_configuration ON aliquot_payments(discount_configuration_id) WHERE paid_by_discount_configuration=TRUE;
DO $$ BEGIN
  CREATE TRIGGER trg_condo_discount_configurations_updated_at BEFORE UPDATE ON condo_discount_configurations FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
  CREATE TRIGGER trg_condo_discount_configuration_details_updated_at BEFORE UPDATE ON condo_discount_configuration_details FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='aliquot_payments' AND column_name='extra_amount') THEN
    ALTER TABLE aliquot_payments DROP COLUMN extra_amount;
  END IF;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

-- Perfil fiscal vigente del predio. Los pagos guardan además una copia
-- histórica en aliquot_payment_transactions.
CREATE TABLE IF NOT EXISTS condo_billing_profiles (
  id                         VARCHAR(36) NOT NULL PRIMARY KEY,
  owner_id                   VARCHAR(36) NOT NULL UNIQUE REFERENCES condo_owners(id) ON DELETE CASCADE,
  profile_type               VARCHAR(20) NOT NULL DEFAULT 'OWNER' CHECK (profile_type IN ('OWNER','OTHER')),
  identification_type        VARCHAR(20) CHECK (identification_type IN ('CEDULA','RUC','PASSPORT')),
  identification_number      VARCHAR(30),
  legal_name                 VARCHAR(255),
  email                      VARCHAR(255),
  phone                      VARCHAR(30),
  address                    TEXT,
  created_by                 VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  updated_by                 VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_condo_billing_profiles_owner ON condo_billing_profiles(owner_id);
DO $$ BEGIN
  CREATE TRIGGER trg_condo_billing_profiles_updated_at
    BEFORE UPDATE ON condo_billing_profiles FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='aliquot_payments' AND column_name='extra_notes') THEN
    ALTER TABLE aliquot_payments DROP COLUMN extra_notes;
  END IF;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE aliquot_payments
    ADD COLUMN IF NOT EXISTS email_send_status VARCHAR(20) NOT NULL DEFAULT 'NOT_SENT',
    ADD COLUMN IF NOT EXISTS email_dispatch_id VARCHAR(36),
    ADD COLUMN IF NOT EXISTS email_batch_id VARCHAR(36),
    ADD COLUMN IF NOT EXISTS email_sent_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS email_last_attempt_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS email_attempt_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS email_last_error TEXT,
    ADD COLUMN IF NOT EXISTS email_sent_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS email_last_recipient VARCHAR(255),
    ADD COLUMN IF NOT EXISTS data_origin VARCHAR(20) NOT NULL DEFAULT 'NUBBIK'
      CHECK (data_origin IN ('LEGACY','NUBBIK'));
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_aliquot_payments_period ON aliquot_payments(period_id);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payments_owner  ON aliquot_payments(owner_id);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payments_status ON aliquot_payments(status);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payments_period_status ON aliquot_payments(period_id, status);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payments_period_status_paid
    ON aliquot_payments(period_id, status, paid_amount);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payments_owner_status ON aliquot_payments(owner_id, status);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payments_email_status ON aliquot_payments(email_send_status);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payments_email_batch ON aliquot_payments(email_batch_id);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payments_data_origin ON aliquot_payments(data_origin);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payments_period_owner_paid_status
    ON aliquot_payments(period_id, owner_id, paid_amount, status);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_aliquot_payments_updated_at
    BEFORE UPDATE ON aliquot_payments FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- Solicitudes de pago enviadas por propietarios desde el portal/app.
-- No afectan saldos hasta que administración las apruebe.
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
  payment_transaction_id VARCHAR(36),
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
  CREATE INDEX IF NOT EXISTS idx_owner_payment_requests_transaction
    ON owner_payment_requests(payment_transaction_id);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_owner_payment_requests_updated_at
    BEFORE UPDATE ON owner_payment_requests FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- Cabecera real del dinero recibido. Un mismo comprobante/transferencia puede
-- aplicarse al período actual y a varios períodos en mora.
CREATE SEQUENCE IF NOT EXISTS condo_payment_receipt_number_seq START WITH 1;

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
                       CHECK (source_type IN ('MANUAL','OCR','PROOF','BANK_MOVEMENT','OWNER_REQUEST','DIRECT_MORA','IMPORT','AGREEMENT_INITIAL')),
  source_reference   VARCHAR(120),
  data_origin        VARCHAR(20)   NOT NULL DEFAULT 'NUBBIK'
                       CHECK (data_origin IN ('LEGACY','NUBBIK')),
  is_historical      BOOLEAN       NOT NULL DEFAULT FALSE,
  owner_payment_request_id VARCHAR(36),
  billing_profile_id      VARCHAR(36),
  billing_profile_type    VARCHAR(20),
  billing_identification_type VARCHAR(20),
  billing_identification_number VARCHAR(30),
  billing_name            VARCHAR(255),
  billing_email           VARCHAR(255),
  billing_phone           VARCHAR(30),
  billing_address         TEXT,
  registered_by      VARCHAR(36),
  created_by         VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by         VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS receipt_number BIGINT;
  ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_profile_id VARCHAR(36);
  ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_profile_type VARCHAR(20);
  ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_identification_type VARCHAR(20);
  ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_identification_number VARCHAR(30);
  ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_name VARCHAR(255);
  ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_email VARCHAR(255);
  ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_phone VARCHAR(30);
  ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_address TEXT;
  ALTER TABLE aliquot_payment_transactions ALTER COLUMN receipt_number
    SET DEFAULT nextval('condo_payment_receipt_number_seq');
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_transactions_owner
    ON aliquot_payment_transactions(owner_id, payment_date DESC, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_transactions_proof
    ON aliquot_payment_transactions(proof_public_id);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_transactions_request
    ON aliquot_payment_transactions(owner_payment_request_id);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_transactions_data_origin
    ON aliquot_payment_transactions(data_origin);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_transactions_billing_profile
    ON aliquot_payment_transactions(billing_profile_id);
  CREATE UNIQUE INDEX IF NOT EXISTS uq_aliquot_payment_transactions_receipt_number
    ON aliquot_payment_transactions(receipt_number)
    WHERE receipt_number IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_transactions_import_id
    ON aliquot_payment_transactions(id)
    WHERE source_type = 'IMPORT';
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- Saldos a favor: excedentes de pagos que no se aplicaron a convenio, mora ni
-- alícuota. Se consumen en períodos futuros y mantienen su transacción origen.
CREATE TABLE IF NOT EXISTS condo_owner_balances (
  id VARCHAR(36) PRIMARY KEY,
  owner_id VARCHAR(36) NOT NULL REFERENCES condo_owners(id) ON DELETE RESTRICT,
  source_transaction_id VARCHAR(36) NOT NULL UNIQUE REFERENCES aliquot_payment_transactions(id) ON DELETE RESTRICT,
  original_amount NUMERIC(12,2) NOT NULL CHECK (original_amount > 0),
  available_amount NUMERIC(12,2) NOT NULL CHECK (available_amount >= 0 AND available_amount <= original_amount),
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CONSUMED','REVERSED')),
  created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS condo_owner_balance_applications (
  id VARCHAR(36) PRIMARY KEY,
  balance_id VARCHAR(36) NOT NULL REFERENCES condo_owner_balances(id) ON DELETE RESTRICT,
  payment_id VARCHAR(36) NOT NULL REFERENCES aliquot_payments(id) ON DELETE RESTRICT,
  period_id VARCHAR(36) NOT NULL REFERENCES condo_expense_periods(id) ON DELETE RESTRICT,
  payment_record_id VARCHAR(36) UNIQUE,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  applied_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_condo_owner_balances_available ON condo_owner_balances(owner_id, status, created_at) WHERE available_amount > 0;
CREATE INDEX IF NOT EXISTS idx_condo_owner_balance_applications_balance ON condo_owner_balance_applications(balance_id, applied_at DESC);
CREATE INDEX IF NOT EXISTS idx_condo_owner_balance_applications_payment ON condo_owner_balance_applications(payment_id, applied_at DESC);
DO $$ BEGIN
  CREATE TRIGGER trg_condo_owner_balances_updated_at BEFORE UPDATE ON condo_owner_balances FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Las reservas se declaran después de condo_owner_balances para que el schema
-- completo también pueda instalarse desde una base vacía.
CREATE TABLE IF NOT EXISTS condo_discount_configuration_reservations (
  id VARCHAR(36) PRIMARY KEY, configuration_id VARCHAR(36) NOT NULL REFERENCES condo_discount_configurations(id) ON DELETE RESTRICT,
  balance_id VARCHAR(36) NOT NULL REFERENCES condo_owner_balances(id) ON DELETE RESTRICT, reserved_amount NUMERIC(12,2) NOT NULL CHECK (reserved_amount > 0),
  consumed_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (consumed_amount BETWEEN 0 AND reserved_amount), status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CONSUMED','REVERSED')),
  created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL, updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(configuration_id,balance_id)
);
CREATE TABLE IF NOT EXISTS condo_discount_configuration_reservation_applications (
  id VARCHAR(36) PRIMARY KEY, detail_id VARCHAR(36) NOT NULL REFERENCES condo_discount_configuration_details(id) ON DELETE RESTRICT,
  reservation_id VARCHAR(36) NOT NULL REFERENCES condo_discount_configuration_reservations(id) ON DELETE RESTRICT,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE(detail_id,reservation_id)
);
CREATE INDEX IF NOT EXISTS idx_discount_configuration_reservations_config ON condo_discount_configuration_reservations(configuration_id,status);
DO $$ BEGIN
  CREATE TRIGGER trg_condo_discount_configuration_reservations_updated_at
    BEFORE UPDATE ON condo_discount_configuration_reservations FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_aliquot_payment_transactions_updated_at
    BEFORE UPDATE ON aliquot_payment_transactions FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- Detalle histórico de cada abono/comprobante registrado sobre una cabecera
-- de alícuota. La cabecera conserva el acumulado; esta tabla conserva la
-- trazabilidad de pagos parciales y sus comprobantes.
CREATE TABLE IF NOT EXISTS aliquot_payment_records (
  id                 VARCHAR(36)   NOT NULL PRIMARY KEY,
  transaction_id     VARCHAR(36),
  payment_id         VARCHAR(36)   NOT NULL,
  owner_id           VARCHAR(36)   NOT NULL,
  period_id          VARCHAR(36)   NOT NULL,
  amount             NUMERIC(10,2) NOT NULL CHECK (amount > 0),
  amount_for_period  NUMERIC(10,2) NOT NULL DEFAULT 0,
  amount_for_mora    NUMERIC(10,2) NOT NULL DEFAULT 0,
  payment_date       DATE          NOT NULL,
  proof_url          TEXT,
  proof_public_id    TEXT,
  notes              TEXT,
  source_type        VARCHAR(20)   NOT NULL DEFAULT 'MANUAL'
                       CHECK (source_type IN ('MANUAL','OCR','PROOF','BANK_MOVEMENT','OWNER_REQUEST','DIRECT_MORA','IMPORT','BALANCE')),
  source_reference   VARCHAR(120),
  data_origin        VARCHAR(20)   NOT NULL DEFAULT 'NUBBIK'
                       CHECK (data_origin IN ('LEGACY','NUBBIK')),
  is_historical      BOOLEAN       NOT NULL DEFAULT FALSE,
  registered_by      VARCHAR(36),
  created_by         VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by         VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- Esta referencia se declara después de crear los registros de pago para que
-- el esquema también pueda inicializarse desde una base vacía.
DO $$ BEGIN
  ALTER TABLE condo_owner_balance_applications
    ADD CONSTRAINT fk_owner_balance_application_payment_record
    FOREIGN KEY (payment_record_id) REFERENCES aliquot_payment_records(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE aliquot_payment_records ADD COLUMN IF NOT EXISTS transaction_id VARCHAR(36);
  ALTER TABLE aliquot_payment_records ADD COLUMN IF NOT EXISTS data_origin VARCHAR(20) NOT NULL DEFAULT 'NUBBIK'
    CHECK (data_origin IN ('LEGACY','NUBBIK'));
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_records_payment
    ON aliquot_payment_records(payment_id, payment_date DESC, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_records_transaction
    ON aliquot_payment_records(transaction_id);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_records_owner
    ON aliquot_payment_records(owner_id, payment_date DESC);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_records_period
    ON aliquot_payment_records(period_id);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_records_period_owner
    ON aliquot_payment_records(period_id, owner_id);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_records_proof
    ON aliquot_payment_records(proof_public_id);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_records_bank_reference
    ON aliquot_payment_records(period_id, source_reference)
    WHERE source_type = 'BANK_MOVEMENT' AND source_reference IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_records_data_origin
    ON aliquot_payment_records(data_origin);
  CREATE INDEX IF NOT EXISTS idx_aliquot_payment_records_aprovic_import
    ON aliquot_payment_records(period_id, owner_id, transaction_id)
    WHERE notes LIKE 'Importación APROVIC pendientes%';
EXCEPTION WHEN OTHERS THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS condo_bank_movement_patterns (
  id                VARCHAR(36)   NOT NULL PRIMARY KEY,
  owner_id          VARCHAR(36)   NOT NULL REFERENCES condo_owners(id) ON DELETE CASCADE,
  period_id         VARCHAR(36)   REFERENCES condo_expense_periods(id) ON DELETE SET NULL,
  column_name       VARCHAR(80)   NOT NULL,
  normalized_value  TEXT          NOT NULL,
  sample_value      TEXT,
  weight            NUMERIC(6,2)  NOT NULL DEFAULT 1,
  match_count       INTEGER       NOT NULL DEFAULT 1,
  last_matched_at   TIMESTAMPTZ,
  created_by        VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by        VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (owner_id, column_name, normalized_value)
);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_condo_bank_movement_patterns_value
    ON condo_bank_movement_patterns(normalized_value);
  CREATE INDEX IF NOT EXISTS idx_condo_bank_movement_patterns_owner
    ON condo_bank_movement_patterns(owner_id);
  CREATE INDEX IF NOT EXISTS idx_condo_bank_movement_patterns_column_value
    ON condo_bank_movement_patterns(column_name, normalized_value);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_condo_bank_movement_patterns_updated_at
    BEFORE UPDATE ON condo_bank_movement_patterns FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- CONDOMINIO — HISTORIAL DE ABONOS A MORA
-- ============================================================

CREATE TABLE IF NOT EXISTS mora_payment_records (
  id                 VARCHAR(36)   NOT NULL PRIMARY KEY,
  -- Sin FK para permitir aplicar este bloque en servidores donde el rol de
  -- despliegue no posee REFERENCES sobre tablas creadas por otro propietario.
  -- Las rutas backend validan propietario y pago antes de insertar.
  owner_id           VARCHAR(36)   NOT NULL,
  -- Pago vencido cuyo saldo se cubrió con este abono. Se mantiene sin FK
  -- por compatibilidad con roles de despliegue sin permiso REFERENCES.
  transaction_id     VARCHAR(36),
  debt_payment_id    VARCHAR(36),
  aliquot_payment_id VARCHAR(36),
  aliquot_payment_record_id VARCHAR(36),
  amount             NUMERIC(10,2) NOT NULL CHECK (amount > 0),
  payment_date       DATE          NOT NULL,
  payment_type       VARCHAR(20)   NOT NULL CHECK (payment_type IN ('ALIQUOT_EXCESS', 'DIRECT')),
  proof_url          TEXT,
  proof_public_id    TEXT,
  notes              TEXT,
  data_origin        VARCHAR(20)   NOT NULL DEFAULT 'NUBBIK'
                       CHECK (data_origin IN ('LEGACY','NUBBIK')),
  registered_by      VARCHAR(36),
  created_by         VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by         VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  ALTER TABLE mora_payment_records ADD COLUMN IF NOT EXISTS transaction_id VARCHAR(36);
  ALTER TABLE mora_payment_records ADD COLUMN IF NOT EXISTS debt_payment_id VARCHAR(36);
  ALTER TABLE mora_payment_records ADD COLUMN IF NOT EXISTS aliquot_payment_record_id VARCHAR(36);
  ALTER TABLE mora_payment_records ADD COLUMN IF NOT EXISTS data_origin VARCHAR(20) NOT NULL DEFAULT 'NUBBIK'
    CHECK (data_origin IN ('LEGACY','NUBBIK'));
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_mora_payment_records_transaction ON mora_payment_records(transaction_id);
  CREATE INDEX IF NOT EXISTS idx_mora_payment_records_owner ON mora_payment_records(owner_id, payment_date DESC);
  CREATE INDEX IF NOT EXISTS idx_mora_payment_records_aliquot ON mora_payment_records(aliquot_payment_id);
  CREATE INDEX IF NOT EXISTS idx_mora_payment_records_debt ON mora_payment_records(debt_payment_id);
  CREATE INDEX IF NOT EXISTS idx_mora_payment_records_payment_record ON mora_payment_records(aliquot_payment_record_id);
  CREATE INDEX IF NOT EXISTS idx_mora_payment_records_data_origin ON mora_payment_records(data_origin);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- CONDOMINIO — EXTRAS POR PAGO DE ALÍCUOTA
-- ============================================================

-- Convenios notariados. Los períodos originales quedan liquidados, mientras
-- las cuotas mantienen por separado la obligación de pago del convenio.
CREATE TABLE IF NOT EXISTS condo_payment_agreements (
  id VARCHAR(36) PRIMARY KEY,
  owner_id VARCHAR(36) NOT NULL REFERENCES condo_owners(id) ON DELETE CASCADE,
  agreement_number VARCHAR(40) NOT NULL UNIQUE,
  payment_plan_type VARCHAR(20) NOT NULL CHECK (payment_plan_type IN ('MONTHLY','CUSTOM')),
  total_amount NUMERIC(12,2) NOT NULL CHECK (total_amount > 0),
  original_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  initial_payment_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (initial_payment_amount >= 0),
  status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','COMPLETED','CANCELLED')),
  notarized_at DATE NOT NULL,
  notary_reference VARCHAR(160),
  notarized_document_url TEXT,
  notarized_document_public_id VARCHAR(255),
  notes TEXT,
  created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS condo_payment_agreement_periods (
  id VARCHAR(36) PRIMARY KEY,
  agreement_id VARCHAR(36) NOT NULL REFERENCES condo_payment_agreements(id) ON DELETE CASCADE,
  payment_id VARCHAR(36) NOT NULL REFERENCES aliquot_payments(id) ON DELETE RESTRICT,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(payment_id)
);
CREATE TABLE IF NOT EXISTS condo_payment_agreement_installments (
  id VARCHAR(36) PRIMARY KEY,
  agreement_id VARCHAR(36) NOT NULL REFERENCES condo_payment_agreements(id) ON DELETE CASCADE,
  installment_no INTEGER NOT NULL CHECK (installment_no > 0), due_date DATE NOT NULL,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0), paid_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PARTIAL','PAID')),
  created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(agreement_id, installment_no)
);
CREATE TABLE IF NOT EXISTS condo_payment_agreement_applications (
  id VARCHAR(36) PRIMARY KEY,
  transaction_id VARCHAR(36) NOT NULL REFERENCES aliquot_payment_transactions(id) ON DELETE RESTRICT,
  installment_id VARCHAR(36) NOT NULL REFERENCES condo_payment_agreement_installments(id) ON DELETE RESTRICT,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0), payment_date DATE NOT NULL,
  created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Aplicación explícita de saldo a favor sobre cuotas de convenio. No representa
-- un nuevo pago: conserva el vínculo con el crédito que ya fue recibido.
CREATE TABLE IF NOT EXISTS condo_payment_agreement_balance_applications (
  id VARCHAR(36) PRIMARY KEY,
  agreement_id VARCHAR(36) NOT NULL REFERENCES condo_payment_agreements(id) ON DELETE RESTRICT,
  installment_id VARCHAR(36) NOT NULL REFERENCES condo_payment_agreement_installments(id) ON DELETE RESTRICT,
  balance_id VARCHAR(36) NOT NULL REFERENCES condo_owner_balances(id) ON DELETE RESTRICT,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  applied_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS condo_payment_agreement_initial_balance_applications (
  id VARCHAR(36) PRIMARY KEY,
  agreement_id VARCHAR(36) NOT NULL REFERENCES condo_payment_agreements(id) ON DELETE RESTRICT,
  balance_id VARCHAR(36) NOT NULL REFERENCES condo_owner_balances(id) ON DELETE RESTRICT,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  applied_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(agreement_id,balance_id)
);
-- Abono inicial recibido al crear un convenio. No es saldo a favor y queda
-- enlazado a su transacción; su distribución FIFO hacia la mora es auditable.
CREATE TABLE IF NOT EXISTS condo_payment_agreement_initial_payment_transactions (
  id VARCHAR(36) PRIMARY KEY,
  agreement_id VARCHAR(36) NOT NULL UNIQUE REFERENCES condo_payment_agreements(id) ON DELETE RESTRICT,
  transaction_id VARCHAR(36) NOT NULL UNIQUE REFERENCES aliquot_payment_transactions(id) ON DELETE RESTRICT,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  payment_date DATE NOT NULL,
  created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS condo_payment_agreement_initial_payment_allocations (
  id VARCHAR(36) PRIMARY KEY,
  initial_payment_transaction_id VARCHAR(36) NOT NULL REFERENCES condo_payment_agreement_initial_payment_transactions(id) ON DELETE RESTRICT,
  payment_id VARCHAR(36) NOT NULL REFERENCES aliquot_payments(id) ON DELETE RESTRICT,
  period_id VARCHAR(36) NOT NULL REFERENCES condo_expense_periods(id) ON DELETE RESTRICT,
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(initial_payment_transaction_id, payment_id)
);
CREATE INDEX IF NOT EXISTS idx_payment_agreements_owner_status ON condo_payment_agreements(owner_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payment_agreement_periods_agreement ON condo_payment_agreement_periods(agreement_id);
CREATE INDEX IF NOT EXISTS idx_payment_agreement_installments_priority ON condo_payment_agreement_installments(agreement_id, status, due_date, installment_no);
CREATE INDEX IF NOT EXISTS idx_payment_agreement_applications_transaction ON condo_payment_agreement_applications(transaction_id);
CREATE INDEX IF NOT EXISTS idx_payment_agreement_applications_installment ON condo_payment_agreement_applications(installment_id);
CREATE INDEX IF NOT EXISTS idx_agreement_balance_applications_agreement ON condo_payment_agreement_balance_applications(agreement_id, applied_at DESC);
CREATE INDEX IF NOT EXISTS idx_agreement_balance_applications_installment ON condo_payment_agreement_balance_applications(installment_id);
CREATE INDEX IF NOT EXISTS idx_agreement_balance_applications_balance ON condo_payment_agreement_balance_applications(balance_id);
CREATE INDEX IF NOT EXISTS idx_agreement_initial_balance_agreement ON condo_payment_agreement_initial_balance_applications(agreement_id);
CREATE INDEX IF NOT EXISTS idx_agreement_initial_balance_balance ON condo_payment_agreement_initial_balance_applications(balance_id);
CREATE INDEX IF NOT EXISTS idx_agreement_initial_payment_transaction ON condo_payment_agreement_initial_payment_transactions(transaction_id);
CREATE INDEX IF NOT EXISTS idx_agreement_initial_payment_allocation_transaction ON condo_payment_agreement_initial_payment_allocations(initial_payment_transaction_id);
CREATE INDEX IF NOT EXISTS idx_agreement_initial_payment_allocation_period ON condo_payment_agreement_initial_payment_allocations(period_id);
DO $$ BEGIN
  CREATE TRIGGER trg_condo_payment_agreements_updated_at BEFORE UPDATE ON condo_payment_agreements FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
  CREATE TRIGGER trg_condo_payment_agreement_installments_updated_at BEFORE UPDATE ON condo_payment_agreement_installments FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS aliquot_payment_extras (
  id          VARCHAR(36)   NOT NULL PRIMARY KEY,
  payment_id  VARCHAR(36)   NOT NULL REFERENCES aliquot_payments(id) ON DELETE CASCADE,
  amount      NUMERIC(10,2) NOT NULL CHECK (amount > 0),
  notes       TEXT          NOT NULL DEFAULT '',
  created_by  VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by  VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_payment_extras_payment ON aliquot_payment_extras(payment_id);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE TRIGGER trg_payment_extras_updated_at
    BEFORE UPDATE ON aliquot_payment_extras FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- CONDOMINIO — ÍTEMS DE GASTO CONFIGURABLES
-- ============================================================

CREATE TABLE IF NOT EXISTS condo_expense_items (
  id            VARCHAR(36)   NOT NULL PRIMARY KEY,
  name          VARCHAR(200)  NOT NULL,
  description   TEXT,
  category      VARCHAR(50)   NOT NULL DEFAULT 'OTHER'
                  CHECK (category IN ('MAINTENANCE','SECURITY','CLEANING','UTILITIES','ADMINISTRATION','OTHER')),
  expense_type  VARCHAR(10)   NOT NULL CHECK (expense_type IN ('FIXED','VARIABLE')),
  amount        NUMERIC(10,2) NOT NULL DEFAULT 0,
  is_active     BOOLEAN       NOT NULL DEFAULT TRUE,
  is_recurring  BOOLEAN       NOT NULL DEFAULT TRUE,
  display_order INT           NOT NULL DEFAULT 0,
  created_by    VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by    VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  CREATE TRIGGER trg_condo_expense_items_updated_at
    BEFORE UPDATE ON condo_expense_items FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- Ítems de gasto por período (snapshot para auditoría / recálculo)
CREATE TABLE IF NOT EXISTS condo_period_expense_items (
  id              VARCHAR(36)   NOT NULL PRIMARY KEY,
  period_id       VARCHAR(36)   NOT NULL REFERENCES condo_expense_periods(id) ON DELETE CASCADE,
  expense_item_id VARCHAR(36)   REFERENCES condo_expense_items(id) ON DELETE SET NULL,
  name            VARCHAR(200)  NOT NULL,
  category        VARCHAR(50)   NOT NULL DEFAULT 'OTHER',
  expense_type    VARCHAR(10)   NOT NULL CHECK (expense_type IN ('FIXED','VARIABLE')),
  amount          NUMERIC(10,2) NOT NULL,
  notes           TEXT,
  created_by      VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by      VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_condo_period_expense_items_period ON condo_period_expense_items(period_id);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- CONDOMINIO — GASTOS ADMINISTRATIVOS REALES
-- ============================================================

CREATE TABLE IF NOT EXISTS condo_admin_expenses (
  id               VARCHAR(36)   NOT NULL PRIMARY KEY,
  expense_date     DATE          NOT NULL,
  expense_type     VARCHAR(20)   NOT NULL DEFAULT 'ADMINISTRATIVE'
                     CHECK (expense_type IN ('ADMINISTRATIVE','BUILDING_SERVICE','MAINTENANCE','OTHER')),
  category         VARCHAR(50)   NOT NULL DEFAULT 'ADMINISTRATION'
                     CHECK (category IN ('MAINTENANCE','SECURITY','CLEANING','UTILITIES','ADMINISTRATION','REPAIR','SUPPLIES','OTHER')),
  vendor           VARCHAR(180)  NOT NULL,
  description      TEXT          NOT NULL,
  amount           NUMERIC(10,2) NOT NULL CHECK (amount > 0),
  payment_method   VARCHAR(30)   NOT NULL DEFAULT 'TRANSFER'
                     CHECK (payment_method IN ('CASH','TRANSFER','CARD','CHECK','OTHER')),
  receipt_url      TEXT          NOT NULL,
  receipt_public_id TEXT         NOT NULL,
  notes            TEXT,
  registered_by    VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_by       VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by       VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  CREATE TRIGGER trg_condo_admin_expenses_updated_at
    BEFORE UPDATE ON condo_admin_expenses FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_condo_admin_expenses_date
    ON condo_admin_expenses(expense_date DESC);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_condo_admin_expenses_type
    ON condo_admin_expenses(expense_type);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_condo_admin_expenses_category
    ON condo_admin_expenses(category);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- CONDOMINIO — CATÁLOGO DE PROVISIONES FINANCIERAS
-- ============================================================

CREATE TABLE IF NOT EXISTS provision_catalog (
  id           VARCHAR(36)   NOT NULL PRIMARY KEY,
  name         VARCHAR(200)  NOT NULL,
  description  TEXT          NOT NULL DEFAULT '',
  calc_type    VARCHAR(10)   NOT NULL DEFAULT 'PERCENTAGE'
                 CHECK (calc_type IN ('PERCENTAGE','FIXED','VARIABLE')),
  value        NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (value >= 0),
  is_active    BOOLEAN       NOT NULL DEFAULT TRUE,
  sort_order   SMALLINT      NOT NULL DEFAULT 0,
  created_by   VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by   VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- Provisiones iniciales (idempotente)
DO $$ BEGIN
  INSERT INTO provision_catalog (id, name, description, calc_type, value, is_active, sort_order)
  VALUES
    ('00000000-0000-0000-0001-000000000001', 'Fondo de Capital',
     'Reserva para mantenimientos mayores y reposición de activos',
     'PERCENTAGE', 0, TRUE, 1),
    ('00000000-0000-0000-0001-000000000002', 'Provisión Incobrables',
     'Reserva para cubrir alícuotas irrecuperables',
     'PERCENTAGE', 0, TRUE, 2)
  ON CONFLICT (id) DO NOTHING;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

-- ============================================================
-- CONDOMINIO — LIBRO AUXILIAR DE FONDOS DE RESERVA
-- ============================================================

CREATE TABLE IF NOT EXISTS condo_fund_entries (
  id             VARCHAR(36)   NOT NULL PRIMARY KEY,
  fund_type      VARCHAR(50)   NOT NULL DEFAULT 'PROVISION',
  provision_id   VARCHAR(36)   REFERENCES provision_catalog(id) ON DELETE SET NULL,
  amount         NUMERIC(10,2) NOT NULL,
  entry_type     VARCHAR(15)   NOT NULL
                   CHECK (entry_type IN ('PROVISION','EXPENDITURE','WRITE_OFF','ADJUSTMENT','REVERSAL')),
  period_id      VARCHAR(36)   REFERENCES condo_expense_periods(id) ON DELETE SET NULL,
  description    TEXT          NOT NULL,
  entry_date     DATE          NOT NULL DEFAULT CURRENT_DATE,
  registered_by  VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_by     VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by     VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_condo_fund_entries_fund_type ON condo_fund_entries(fund_type);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_condo_fund_entries_period ON condo_fund_entries(period_id);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

DO $$ BEGIN
  CREATE INDEX IF NOT EXISTS idx_condo_fund_entries_entry_date ON condo_fund_entries(entry_date DESC);
EXCEPTION WHEN OTHERS THEN NULL; END $$;

-- ============================================================
-- AUDITORÍA DE CREACIÓN / EDICIÓN
-- ============================================================

DO $$
DECLARE
  audit_table TEXT;
BEGIN
  FOREACH audit_table IN ARRAY ARRAY[
    'users',
    'departments',
    'employees',
    'obligation_catalog',
    'employee_obligations',
    'payroll_periods',
    'payroll_details',
    'obligation_payment_records',
    'vacation_balances',
    'vacation_requests',
    'shift_templates',
    'shift_assignments',
    'loans',
    'announcements',
    'announcement_recipients',
    'condo_config',
    'condo_owners',
    'condo_expense_periods',
    'aliquot_payments',
    'aliquot_payment_transactions',
    'aliquot_payment_records',
    'mora_payment_records',
    'aliquot_payment_extras',
    'condo_expense_items',
    'condo_period_expense_items',
    'condo_admin_expenses',
    'provision_catalog',
    'condo_fund_entries'
  ]
  LOOP
    BEGIN
      EXECUTE format(
        'ALTER TABLE %I ADD COLUMN IF NOT EXISTS created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL',
        audit_table
      );
      EXECUTE format(
        'ALTER TABLE %I ADD COLUMN IF NOT EXISTS updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL',
        audit_table
      );
    EXCEPTION WHEN OTHERS THEN NULL;
    END;
  END LOOP;
END $$;

-- ============================================================
-- MIGRACIONES INCREMENTALES (idempotentes)
-- Se ejecutan en bases existentes para añadir columnas/tablas
-- nuevas sin tocar datos. En instalaciones frescas los IF NOT
-- EXISTS no encuentran nada y el bloque termina en un no-op.
-- En hosting compartido donde el usuario no es dueño de las
-- tablas (creadas por otro usuario), el bloque se omite por
-- completo — las tablas ya contienen todas las columnas.
-- ============================================================
DO $$
DECLARE
  v_fondo_id VARCHAR(36) := 'a0000003-0000-0000-0000-000000000003';
  v_quiro_id VARCHAR(36) := 'a0000004-0000-0000-0000-000000000004';
  v_hipo_id  VARCHAR(36) := 'a0000005-0000-0000-0000-000000000005';
  v_owner    TEXT;
BEGIN
  -- ── Guardia de propiedad ─────────────────────────────────────
  -- Solo ejecutar ALTER TABLE si el usuario actual es dueño de
  -- las tablas. Si no lo es (hosting compartido, otro usuario
  -- creó las tablas), las tablas ya incluyen todas las columnas
  -- del schema actual y no se necesita ninguna migración.
  SELECT tableowner INTO v_owner
  FROM pg_tables
  WHERE schemaname = 'public' AND tablename = 'employees';

  IF v_owner IS DISTINCT FROM current_user THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'employees'
      AND column_name = 'iess_quirografario'
  ) THEN
    ALTER TABLE employees
      ADD COLUMN iess_quirografario NUMERIC(10,2) NOT NULL DEFAULT 0;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'employees'
      AND column_name = 'iess_hipotecario'
  ) THEN
    ALTER TABLE employees
      ADD COLUMN iess_hipotecario NUMERIC(10,2) NOT NULL DEFAULT 0;
  END IF;

  -- ── payroll_details: iess_loans (v2) ────────────────────────
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'payroll_details'
      AND column_name = 'iess_loans'
  ) THEN
    ALTER TABLE payroll_details
      ADD COLUMN iess_loans NUMERIC(10,2) NOT NULL DEFAULT 0;
  END IF;

  -- ── payroll_details: fondos_payout_mode (v4) ────────────────
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'payroll_details'
      AND column_name = 'fondos_payout_mode'
  ) THEN
    ALTER TABLE payroll_details
      ADD COLUMN fondos_payout_mode VARCHAR(10) NOT NULL DEFAULT 'MONTHLY'
        CHECK (fondos_payout_mode IN ('MONTHLY', 'IESS'));
  END IF;

  -- ── condo_expense_periods: variable_notes (v2) ──────────────
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'condo_expense_periods'
      AND column_name = 'variable_notes'
  ) THEN
    ALTER TABLE condo_expense_periods ADD COLUMN variable_notes TEXT;
  END IF;

  -- ── condo_config: porcentajes de provisión (v4) ─────────────
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'condo_config'
      AND column_name = 'capital_reserve_pct'
  ) THEN
    ALTER TABLE condo_config ADD COLUMN capital_reserve_pct NUMERIC(5,2) NOT NULL DEFAULT 0;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'condo_config'
      AND column_name = 'bad_debt_pct'
  ) THEN
    ALTER TABLE condo_config ADD COLUMN bad_debt_pct NUMERIC(5,2) NOT NULL DEFAULT 0;
  END IF;

  -- ── condo_config: tipos de provisión (v6) ───────────────────
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'condo_config'
      AND column_name = 'capital_reserve_type'
  ) THEN
    ALTER TABLE condo_config ADD COLUMN capital_reserve_type VARCHAR(10) NOT NULL DEFAULT 'PERCENTAGE'
      CHECK (capital_reserve_type IN ('PERCENTAGE','FIXED'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'condo_config'
      AND column_name = 'bad_debt_type'
  ) THEN
    ALTER TABLE condo_config ADD COLUMN bad_debt_type VARCHAR(10) NOT NULL DEFAULT 'PERCENTAGE'
      CHECK (bad_debt_type IN ('PERCENTAGE','FIXED'));
  END IF;

  -- ── condo_expense_periods: provisiones y grand_total (v4) ───
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'condo_expense_periods'
      AND column_name = 'capital_reserve'
  ) THEN
    ALTER TABLE condo_expense_periods ADD COLUMN capital_reserve NUMERIC(10,2) NOT NULL DEFAULT 0;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'condo_expense_periods'
      AND column_name = 'bad_debt_provision'
  ) THEN
    ALTER TABLE condo_expense_periods ADD COLUMN bad_debt_provision NUMERIC(10,2) NOT NULL DEFAULT 0;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'condo_expense_periods'
      AND column_name = 'total_provisions'
  ) THEN
    ALTER TABLE condo_expense_periods ADD COLUMN total_provisions NUMERIC(10,2) NOT NULL DEFAULT 0;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'condo_expense_periods'
      AND column_name = 'grand_total'
  ) THEN
    ALTER TABLE condo_expense_periods ADD COLUMN grand_total NUMERIC(10,2) NOT NULL DEFAULT 0;
  END IF;

  -- ── condo_fund_entries: tabla del libro auxiliar (v4) ───────
  IF NOT EXISTS (
    SELECT FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'condo_fund_entries'
  ) THEN
    CREATE TABLE condo_fund_entries (
      id             VARCHAR(36)   NOT NULL PRIMARY KEY,
      fund_type      VARCHAR(20)   NOT NULL
                       CHECK (fund_type IN ('CAPITAL_RESERVE', 'BAD_DEBT')),
      amount         NUMERIC(10,2) NOT NULL,
      entry_type     VARCHAR(15)   NOT NULL
                       CHECK (entry_type IN ('PROVISION','EXPENDITURE','WRITE_OFF','ADJUSTMENT','REVERSAL')),
      period_id      VARCHAR(36)   REFERENCES condo_expense_periods(id) ON DELETE SET NULL,
      description    TEXT          NOT NULL,
      entry_date     DATE          NOT NULL DEFAULT CURRENT_DATE,
      registered_by  VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
      created_by     VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
      updated_by     VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
      created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW()
    );
  END IF;

  -- ── obligation_catalog: payment_mode (v4) ───────────────────
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'obligation_catalog'
      AND column_name = 'payment_mode'
  ) THEN
    ALTER TABLE obligation_catalog
      ADD COLUMN payment_mode VARCHAR(20) NOT NULL DEFAULT 'MONTHLY'
        CHECK (payment_mode IN ('MONTHLY', 'LUMP_SUM'));
  END IF;

  -- ── obligation_catalog: payment_month (v4) ──────────────────
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'obligation_catalog'
      AND column_name = 'payment_month'
  ) THEN
    ALTER TABLE obligation_catalog
      ADD COLUMN payment_month SMALLINT CHECK (payment_month BETWEEN 1 AND 12);
  END IF;

  -- ── obligation_catalog: payment_day (v5) ────────────────────
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'obligation_catalog'
      AND column_name = 'payment_day'
  ) THEN
    ALTER TABLE obligation_catalog
      ADD COLUMN payment_day SMALLINT CHECK (payment_day BETWEEN 1 AND 31);
  END IF;

  -- ── employee_obligations: payout_mode constraint (v4) ───────
  -- Actualiza el CHECK para admitir 'MONTHLY' en bases existentes.
  ALTER TABLE employee_obligations
    DROP CONSTRAINT IF EXISTS employee_obligations_payout_mode_check;
  ALTER TABLE employee_obligations
    ADD CONSTRAINT employee_obligations_payout_mode_check
      CHECK (payout_mode IN ('IESS', 'EMPLOYEE', 'MONTHLY'));

  -- ── employee_obligations: prefer_monthly (v5) ───────────────
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'employee_obligations'
      AND column_name = 'prefer_monthly'
  ) THEN
    ALTER TABLE employee_obligations
      ADD COLUMN prefer_monthly BOOLEAN NOT NULL DEFAULT FALSE;
  END IF;

  -- ── Migrar employee_labor_obligations → employee_obligations ─
  IF EXISTS (
    SELECT FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'employee_labor_obligations'
  ) THEN
    -- Fondo de reserva
    INSERT INTO employee_obligations
      (id, employee_id, obligation_id, is_active, payout_mode)
    SELECT SUBSTRING(MD5(employee_id || v_fondo_id) FROM 1 FOR 36),
           employee_id, v_fondo_id, fondos_reserva_aplica, 'IESS'
    FROM employee_labor_obligations
    ON CONFLICT (employee_id, obligation_id) DO NOTHING;
    -- Préstamo quirografario
    INSERT INTO employee_obligations
      (id, employee_id, obligation_id, is_active, override_value)
    SELECT SUBSTRING(MD5(employee_id || v_quiro_id) FROM 1 FOR 36),
           employee_id, v_quiro_id, TRUE, iess_quirografario
    FROM employee_labor_obligations WHERE iess_quirografario > 0
    ON CONFLICT (employee_id, obligation_id) DO NOTHING;
    -- Préstamo hipotecario
    INSERT INTO employee_obligations
      (id, employee_id, obligation_id, is_active, override_value)
    SELECT SUBSTRING(MD5(employee_id || v_hipo_id) FROM 1 FOR 36),
           employee_id, v_hipo_id, TRUE, iess_hipotecario
    FROM employee_labor_obligations WHERE iess_hipotecario > 0
    ON CONFLICT (employee_id, obligation_id) DO NOTHING;
    DROP TABLE employee_labor_obligations;
  END IF;

END $$;

-- ============================================================
-- SEMILLA — CATÁLOGO DE OBLIGACIONES BASE
-- ============================================================

DO $seed$ BEGIN

INSERT INTO obligation_catalog
  (id, code, name, description, calc_type, default_value, payer, recipient,
   is_system, is_active, display_order, payment_mode, payment_month, payment_day)
VALUES
  ('a0000001-0000-0000-0000-000000000001', 'IESS_EMPLOYEE',
   'Aporte IESS Empleado',
   'Aporte personal obligatorio — 9.45% del sueldo imponible',
   'PERCENTAGE', 0.0945, 'EMPLOYEE', 'IESS', TRUE, TRUE, 1, 'MONTHLY', NULL, NULL),

  ('a0000002-0000-0000-0000-000000000002', 'IESS_EMPLOYER',
   'Aporte Patronal IESS',
   'Aporte patronal obligatorio — 11.15% del sueldo imponible',
   'PERCENTAGE', 0.1115, 'EMPLOYER', 'IESS', TRUE, TRUE, 2, 'MONTHLY', NULL, NULL),

  ('a0000003-0000-0000-0000-000000000003', 'FONDO_RESERVA',
   'Fondo de Reserva',
   'Fondo de reserva patronal — 8.33% del salario mensual (desde mes 13)',
   'PERCENTAGE', 0.0833, 'EMPLOYER', 'IESS', TRUE, TRUE, 3, 'MONTHLY', NULL, NULL),

  ('a0000004-0000-0000-0000-000000000004', 'IESS_QUIROGRAFARIO',
   'Préstamo Quirografario IESS',
   'Descuento mensual por préstamo quirografario IESS',
   'FIXED', NULL, 'EMPLOYEE', 'IESS', FALSE, TRUE, 4, 'MONTHLY', NULL, NULL),

  ('a0000005-0000-0000-0000-000000000005', 'IESS_HIPOTECARIO',
   'Préstamo Hipotecario IESS',
   'Descuento mensual por préstamo hipotecario IESS',
   'FIXED', NULL, 'EMPLOYEE', 'IESS', FALSE, TRUE, 5, 'MONTHLY', NULL, NULL),

  ('a0000006-0000-0000-0000-000000000006', 'DECIMO_TERCERO',
   'Décimo Tercero',
   'Decimotercer sueldo — 1/12 del salario mensual (provisión mensual obligatoria)',
   'PERCENTAGE', 0.0833, 'EMPLOYER', 'EMPLOYEE', TRUE, TRUE, 6, 'MONTHLY', NULL, NULL),

  ('a0000007-0000-0000-0000-000000000007', 'DECIMO_CUARTO',
   'Décimo Cuarto',
   'Decimocuarto sueldo — 1/12 del SBU vigente (provisión mensual; ajustar default_value = SBU/12)',
   'FIXED', 38.33, 'EMPLOYER', 'EMPLOYEE', TRUE, TRUE, 7, 'MONTHLY', NULL, NULL)
ON CONFLICT (code) DO NOTHING;

EXCEPTION WHEN OTHERS THEN NULL;
END $seed$;

-- ============================================================
-- MIGRACIÓN INCREMENTAL — provision_catalog + condo_fund_entries
-- Bloques independientes con EXCEPTION WHEN OTHERS THEN NULL
-- para bases existentes donde el usuario puede no ser dueño.
-- ============================================================

-- Crear provision_catalog en bases existentes (si no existe)
DO $$ BEGIN
  CREATE TABLE IF NOT EXISTS provision_catalog (
    id           VARCHAR(36)   NOT NULL PRIMARY KEY,
    name         VARCHAR(200)  NOT NULL,
    description  TEXT          NOT NULL DEFAULT '',
    calc_type    VARCHAR(10)   NOT NULL DEFAULT 'PERCENTAGE'
                   CHECK (calc_type IN ('PERCENTAGE','FIXED','VARIABLE')),
    value        NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (value >= 0),
    is_active    BOOLEAN       NOT NULL DEFAULT TRUE,
    sort_order   SMALLINT      NOT NULL DEFAULT 0,
    created_by   VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
    updated_by   VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
    created_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW()
  );
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

-- Provisiones iniciales en bases existentes (idempotente)
DO $$ BEGIN
  INSERT INTO provision_catalog (id, name, description, calc_type, value, is_active, sort_order)
  VALUES
    ('00000000-0000-0000-0001-000000000001', 'Fondo de Capital',
     'Reserva para mantenimientos mayores y reposición de activos',
     'PERCENTAGE', 0, TRUE, 1),
    ('00000000-0000-0000-0001-000000000002', 'Provisión Incobrables',
     'Reserva para cubrir alícuotas irrecuperables',
     'PERCENTAGE', 0, TRUE, 2)
  ON CONFLICT (id) DO NOTHING;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

-- Eliminar CHECK constraint de fund_type en condo_fund_entries
DO $$ BEGIN
  ALTER TABLE condo_fund_entries
    DROP CONSTRAINT IF EXISTS condo_fund_entries_fund_type_check;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

-- Añadir columna provision_id a condo_fund_entries
DO $$ BEGIN
  ALTER TABLE condo_fund_entries
    ADD COLUMN IF NOT EXISTS provision_id VARCHAR(36)
      REFERENCES provision_catalog(id) ON DELETE SET NULL;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

-- Ampliar CHECK de provision_catalog.calc_type para incluir VARIABLE
DO $$ BEGIN
  ALTER TABLE provision_catalog
    DROP CONSTRAINT IF EXISTS provision_catalog_calc_type_check;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE provision_catalog
    ADD CONSTRAINT provision_catalog_calc_type_check
      CHECK (calc_type IN ('PERCENTAGE','FIXED','VARIABLE'));
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

-- ============================================================
-- RBAC dinámico: roles, permisos y menú configurable (v10)
-- ============================================================

CREATE OR REPLACE FUNCTION pg_temp.rbac_seed_id(seed TEXT)
RETURNS VARCHAR AS $$
  SELECT substr(md5(seed), 1, 8) || '-' ||
         substr(md5(seed), 9, 4) || '-' ||
         substr(md5(seed), 13, 4) || '-' ||
         substr(md5(seed), 17, 4) || '-' ||
         substr(md5(seed), 21, 12);
$$ LANGUAGE SQL IMMUTABLE;

CREATE TABLE IF NOT EXISTS roles (
  id          VARCHAR(36)  NOT NULL PRIMARY KEY,
  code        VARCHAR(50)  NOT NULL UNIQUE,
  name        VARCHAR(100) NOT NULL,
  description TEXT,
  is_system   BOOLEAN      NOT NULL DEFAULT FALSE,
  is_active   BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS permission_components (
  id          VARCHAR(36)  NOT NULL PRIMARY KEY,
  code        VARCHAR(80)  NOT NULL UNIQUE,
  name        VARCHAR(120) NOT NULL,
  description TEXT,
  is_active   BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS permission_actions (
  id          VARCHAR(36)  NOT NULL PRIMARY KEY,
  code        VARCHAR(50)  NOT NULL UNIQUE,
  name        VARCHAR(80)  NOT NULL,
  description TEXT,
  is_active   BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS permissions (
  id           VARCHAR(36)  NOT NULL PRIMARY KEY,
  key          VARCHAR(150) NOT NULL UNIQUE,
  name         VARCHAR(150) NOT NULL,
  description  TEXT,
  component_id VARCHAR(36)  NOT NULL REFERENCES permission_components(id) ON DELETE CASCADE,
  action_id    VARCHAR(36)  NOT NULL REFERENCES permission_actions(id) ON DELETE CASCADE,
  is_active    BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (component_id, action_id)
);

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id       VARCHAR(36) NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id VARCHAR(36) NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE IF NOT EXISTS menu_options (
  id            VARCHAR(36)  NOT NULL PRIMARY KEY,
  name          VARCHAR(100) NOT NULL UNIQUE,
  label         VARCHAR(100) NOT NULL,
  path          VARCHAR(255),
  icon          VARCHAR(50),
  parent_id     VARCHAR(36)  REFERENCES menu_options(id) ON DELETE CASCADE,
  sort_order    INT          NOT NULL DEFAULT 0,
  is_active     BOOLEAN      NOT NULL DEFAULT TRUE,
  is_navigation BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS role_menu_options (
  role_id        VARCHAR(36) NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  menu_option_id VARCHAR(36) NOT NULL REFERENCES menu_options(id) ON DELETE CASCADE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (role_id, menu_option_id)
);

DO $$ BEGIN
  CREATE TRIGGER trg_roles_updated_at
    BEFORE UPDATE ON roles FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER trg_permission_components_updated_at
    BEFORE UPDATE ON permission_components FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER trg_permission_actions_updated_at
    BEFORE UPDATE ON permission_actions FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER trg_permissions_updated_at
    BEFORE UPDATE ON permissions FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE TRIGGER trg_menu_options_updated_at
    BEFORE UPDATE ON menu_options FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

INSERT INTO roles (id, code, name, description, is_system)
SELECT pg_temp.rbac_seed_id('role:' || seed.code), seed.code, seed.name, seed.description, TRUE
FROM (VALUES
  ('ADMIN', 'Administrador del sistema', 'Acceso total a configuración, seguridad y operación.'),
  ('ADMINISTRADOR', 'Administrador operativo', 'Gestión operativa del sistema. Reemplaza al antiguo HR.'),
  ('SUPERVISOR', 'Supervisor', 'Supervisión y operación limitada.'),
  ('EMPLEADO', 'Empleado', 'Acceso básico autenticado.'),
  ('PROPIETARIO', 'Propietario', 'Acceso al portal de propietarios para consultar y cargar comprobantes.')
) AS seed(code, name, description)
ON CONFLICT (code) DO NOTHING;

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS role_id VARCHAR(36) REFERENCES roles(id);

DO $$ BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'users'
      AND column_name = 'role'
  ) THEN
    UPDATE users u
    SET role_id = r.id
    FROM roles r
    WHERE u.role_id IS NULL
      AND r.code = CASE u.role::TEXT
        WHEN 'ADMIN' THEN 'ADMIN'
        WHEN 'HR' THEN 'ADMINISTRADOR'
        WHEN 'ADMINISTRADOR' THEN 'ADMINISTRADOR'
        WHEN 'SUPERVISOR' THEN 'SUPERVISOR'
        WHEN 'PROPIETARIO' THEN 'PROPIETARIO'
        ELSE 'EMPLEADO'
      END;
  END IF;
END $$;

UPDATE users
SET role_id = (SELECT id FROM roles WHERE code = 'EMPLEADO')
WHERE role_id IS NULL;

ALTER TABLE users
  ALTER COLUMN role_id SET DEFAULT 'c75ae217-7853-3529-a4f8-218aeb3f96e7';

DO $$ BEGIN
  ALTER TABLE users ALTER COLUMN role_id SET NOT NULL;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

ALTER TABLE users DROP COLUMN IF EXISTS role;

DO $$ BEGIN
  DROP TYPE IF EXISTS user_role;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

INSERT INTO permission_components (id, code, name, description)
SELECT pg_temp.rbac_seed_id('component:' || seed.code), seed.code, seed.name, seed.description
FROM (VALUES
  ('dashboard', 'Dashboard', 'Panel principal'),
  ('employees', 'Empleados', 'Gestión de empleados'),
  ('departments', 'Departamentos', 'Gestión de departamentos'),
  ('payroll', 'Nómina', 'Períodos y detalles de nómina'),
  ('labor_obligations', 'Obligaciones laborales', 'Obligaciones y pagos laborales'),
  ('vacations', 'Vacaciones', 'Solicitudes y acumulación de vacaciones'),
  ('shifts', 'Turnos', 'Turnos de guardias'),
  ('announcements', 'Comunicados', 'Comunicados internos'),
  ('condo_dashboard', 'Inicio módulo', 'Inicio del módulo de condominio/ciudadela'),
  ('condo_owners', 'Propietarios', 'Gestión de propietarios'),
  ('condo_expenses', 'Gastos de período', 'Catálogo de gastos de período'),
  ('condo_admin_expenses', 'Gastos administrativos', 'Gastos administrativos reales'),
  ('condo_periods', 'Períodos', 'Períodos de alícuotas/cuotas'),
  ('condo_period_detail', 'Detalle de período', 'Detalle, generación, cierre, pagos, comprobantes y correos del período'),
  ('condo_payments', 'Pagos', 'Pagos, comprobantes, OCR y cargos extras'),
  ('condo_morosidad', 'Morosidad', 'Morosidad y pagos de mora'),
  ('condo_reports', 'Reportes', 'Reportes del módulo'),
  ('condo_config', 'Configuración', 'Configuración del módulo'),
  ('condo_funds', 'Fondos', 'Fondos y movimientos'),
  ('condo_provisions', 'Provisiones', 'Catálogo de provisiones'),
  ('owner_portal', 'Portal cliente', 'Portal de propietarios para consultar estado y cargar comprobantes'),
  ('users', 'Usuarios', 'Gestión de usuarios'),
  ('roles', 'Roles', 'Gestión de roles'),
  ('permissions', 'Permisos', 'Gestión de permisos'),
  ('menu_options', 'Opciones de menú', 'Gestión del catálogo de menú'),
  ('role_permissions', 'Permisos por rol', 'Asignación de permisos a roles'),
  ('role_menu_options', 'Menú por rol', 'Asignación de menú a roles'),
  ('login_attempts', 'Intentos de login', 'Auditoria, bloqueos y configuracion de intentos de inicio de sesion'),
  ('api_rate_limits', 'Rate limit de APIs', 'Auditoria, bloqueos de IP y configuracion de limites de APIs')
) AS seed(code, name, description)
ON CONFLICT (code) DO NOTHING;

INSERT INTO permission_actions (id, code, name, description)
SELECT pg_temp.rbac_seed_id('action:' || seed.code), seed.code, seed.name, seed.description
FROM (VALUES
  ('view', 'Ver', 'Consultar información'),
  ('create', 'Crear', 'Crear registros'),
  ('update', 'Editar', 'Editar registros'),
  ('delete', 'Eliminar', 'Eliminar o desactivar registros'),
  ('approve', 'Aprobar', 'Aprobar o revisar solicitudes'),
  ('generate', 'Generar', 'Generar procesos del módulo'),
  ('close', 'Cerrar', 'Cerrar períodos'),
  ('reopen', 'Reabrir', 'Reabrir períodos cerrados'),
  ('import', 'Importar', 'Importar datos'),
  ('upload', 'Subir archivos', 'Cargar archivos o comprobantes'),
  ('send_email', 'Enviar email', 'Enviar correos del sistema'),
  ('register_payment', 'Registrar pago', 'Registrar pagos'),
  ('manage_mora', 'Gestionar mora', 'Ajustar o pagar mora'),
  ('scan_ocr', 'OCR', 'Procesar OCR o lectura de movimientos'),
  ('download_pdf', 'PDF', 'Descargar documentos PDF')
) AS seed(code, name, description)
ON CONFLICT (code) DO NOTHING;

INSERT INTO permissions (id, key, name, description, component_id, action_id)
SELECT pg_temp.rbac_seed_id('permission:' || c.code || '.' || a.code),
       c.code || '.' || a.code,
       c.name || ' - ' || a.name,
       a.description || ' en ' || c.name,
       c.id,
       a.id
FROM permission_components c
CROSS JOIN permission_actions a
ON CONFLICT (key) DO NOTHING;

INSERT INTO menu_options (id, name, label, path, icon, parent_id, sort_order, is_navigation)
SELECT pg_temp.rbac_seed_id('menu:' || seed.name), seed.name, seed.label, seed.path, seed.icon,
       CASE WHEN seed.parent_name IS NULL THEN NULL ELSE pg_temp.rbac_seed_id('menu:' || seed.parent_name) END,
       seed.sort_order, seed.is_navigation
FROM (VALUES
  ('dashboard', 'Dashboard', '/dashboard', 'pi-home', NULL, 10, TRUE),
  ('employees', 'Empleados', '/employees', 'pi-users', NULL, 20, TRUE),
  ('employees_new', 'Nuevo empleado', '/employees/new', 'pi-user-plus', 'employees', 21, FALSE),
  ('employees_detail', 'Detalle de empleado', '/employees/:id', 'pi-id-card', 'employees', 22, FALSE),
  ('employees_edit', 'Editar empleado', '/employees/:id/edit', 'pi-pencil', 'employees', 23, FALSE),
  ('payroll', 'Nómina', '/payroll', 'pi-money-bill', NULL, 30, TRUE),
  ('payroll_detail', 'Detalle de nómina', '/payroll/:id', 'pi-list', 'payroll', 31, FALSE),
  ('labor_obligations', 'Obligaciones laborales', '/labor-obligations', 'pi-briefcase', NULL, 40, TRUE),
  ('labor_obligations_catalog', 'Catálogo', '/labor-obligations/catalog', 'pi-list-check', 'labor_obligations', 41, TRUE),
  ('labor_obligations_payments', 'Pagos laborales', '/labor-obligations/payments', 'pi-credit-card', 'labor_obligations', 42, TRUE),
  ('vacations', 'Vacaciones', '/vacations', 'pi-sun', NULL, 50, TRUE),
  ('shifts', 'Turnos de guardias', '/shifts', 'pi-calendar', NULL, 60, TRUE),
  ('announcements', 'Comunicados', '/announcements', 'pi-megaphone', NULL, 70, TRUE),
  ('announcements_new', 'Nuevo comunicado', '/announcements/new', 'pi-plus', 'announcements', 71, FALSE),
  ('condominium', 'Condominio', '/condominium', 'pi-building', NULL, 80, TRUE),
  ('condominium_dashboard', 'Inicio', '/condominium', 'pi-home', 'condominium', 81, TRUE),
  ('condominium_owners', 'Propietarios', '/condominium/owners', 'pi-users', 'condominium', 82, TRUE),
  ('condominium_expenses', 'Gastos de período', '/condominium/expenses', 'pi-list-check', 'condominium', 83, TRUE),
  ('condominium_admin_expenses', 'Gastos Admin.', '/condominium/admin-expenses', 'pi-receipt', 'condominium', 84, TRUE),
  ('condominium_periods', 'Períodos', '/condominium/periods', 'pi-calendar', 'condominium', 85, TRUE),
  ('condominium_period_detail', 'Detalle de período', '/condominium/periods/:id', 'pi-list', 'condominium_periods', 86, FALSE),
  ('condominium_payment_requests', 'Solicitudes', '/condominium/payment-requests', 'pi-inbox', 'condominium', 87, TRUE),
  ('condominium_morosidad', 'Morosidad', '/condominium/morosidad', 'pi-exclamation-circle', 'condominium', 88, TRUE),
  ('condominium_resident_history', 'Historial residente', '/condominium/resident-history', 'pi-id-card', 'condominium', 89, TRUE),
  ('condominium_config', 'Configuración', '/condominium/config', 'pi-cog', 'condominium', 89, TRUE),
  ('condominium_funds', 'Fondos Reserva', '/condominium/funds', 'pi-wallet', 'condominium', 90, TRUE),
  ('condominium_provisions', 'Provisiones', '/condominium/provisions', 'pi-shield', 'condominium', 91, TRUE),
  ('condominium_reports', 'Reportes', '/condominium/reports', 'pi-chart-bar', 'condominium', 92, TRUE),
  ('owner_portal', 'Portal cliente', '/cliente', 'pi-id-card', NULL, 95, TRUE),
  ('owner_portal_summary', 'Resumen', '/cliente/resumen', 'pi-chart-line', 'owner_portal', 96, TRUE),
  ('owner_portal_payments', 'Pagos', '/cliente/pagos', 'pi-cloud-upload', 'owner_portal', 97, TRUE),
  ('owner_portal_history', 'Historial', '/cliente/historial', 'pi-list', 'owner_portal', 98, TRUE),
  ('owner_portal_profile', 'Perfil', '/cliente/perfil', 'pi-user', 'owner_portal', 99, TRUE),
  ('security', 'Seguridad', '/security', 'pi-lock', NULL, 100, TRUE),
  ('security_roles', 'Roles', '/security/roles', 'pi-id-card', 'security', 101, TRUE),
  ('security_permissions', 'Permisos', '/security/permissions', 'pi-key', 'security', 102, TRUE),
  ('security_role_permissions', 'Permisos por rol', '/security/role-permissions', 'pi-user-edit', 'security', 103, TRUE),
  ('security_menu_options', 'Opciones de menú', '/security/menu-options', 'pi-list', 'security', 104, TRUE),
  ('security_role_menu_options', 'Menú por rol', '/security/role-menu-options', 'pi-sitemap', 'security', 105, TRUE),
  ('security_login_attempts', 'Intentos de login', '/security/login-attempts', 'pi-shield', 'security', 106, TRUE),
  ('security_api_rate_limits', 'Rate limit APIs', '/security/api-rate-limits', 'pi-ban', 'security', 107, TRUE)
) AS seed(name, label, path, icon, parent_name, sort_order, is_navigation)
ON CONFLICT (name) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'ADMIN'
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
JOIN permissions p ON TRUE
JOIN permission_components c ON c.id = p.component_id
JOIN permission_actions a ON a.id = p.action_id
WHERE r.code = 'ADMINISTRADOR'
  AND c.code NOT IN ('roles','permissions','menu_options','role_permissions','role_menu_options')
  AND NOT (c.code = 'users' AND a.code IN ('delete'))
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
JOIN permissions p ON TRUE
JOIN permission_components c ON c.id = p.component_id
JOIN permission_actions a ON a.id = p.action_id
WHERE r.code = 'SUPERVISOR'
  AND (
    (c.code IN ('dashboard','vacations','shifts') AND a.code IN ('view','create','update','delete','approve','generate','download_pdf'))
    OR (c.code IN ('employees','condo_dashboard','condo_owners','condo_periods','condo_period_detail','condo_morosidad','condo_reports') AND a.code = 'view')
  )
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
JOIN permissions p ON TRUE
JOIN permission_components c ON c.id = p.component_id
JOIN permission_actions a ON a.id = p.action_id
WHERE r.code = 'EMPLEADO'
  AND c.code IN ('dashboard','vacations','shifts')
  AND a.code = 'view'
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
JOIN permissions p ON TRUE
JOIN permission_components c ON c.id = p.component_id
JOIN permission_actions a ON a.id = p.action_id
WHERE r.code = 'PROPIETARIO'
  AND c.code = 'owner_portal'
  AND a.code IN ('view','update','upload')
ON CONFLICT DO NOTHING;

INSERT INTO role_menu_options (role_id, menu_option_id)
SELECT r.id, mo.id
FROM roles r
CROSS JOIN menu_options mo
WHERE r.code = 'ADMIN'
ON CONFLICT DO NOTHING;

INSERT INTO role_menu_options (role_id, menu_option_id)
SELECT r.id, mo.id
FROM roles r
CROSS JOIN menu_options mo
WHERE r.code = 'ADMINISTRADOR'
  AND mo.name NOT LIKE 'security%'
ON CONFLICT DO NOTHING;

INSERT INTO role_menu_options (role_id, menu_option_id)
SELECT r.id, mo.id
FROM roles r
JOIN menu_options mo ON mo.name IN (
  'dashboard','employees','shifts','vacations',
  'condominium','condominium_dashboard','condominium_owners',
  'condominium_periods','condominium_period_detail',
  'condominium_morosidad','condominium_resident_history','condominium_reports'
)
WHERE r.code = 'SUPERVISOR'
ON CONFLICT DO NOTHING;

INSERT INTO role_menu_options (role_id, menu_option_id)
SELECT r.id, mo.id
FROM roles r
JOIN menu_options mo ON mo.name IN ('dashboard','vacations','shifts')
WHERE r.code = 'EMPLEADO'
ON CONFLICT DO NOTHING;

INSERT INTO role_menu_options (role_id, menu_option_id)
SELECT r.id, mo.id
FROM roles r
JOIN menu_options mo ON mo.name IN (
  'owner_portal',
  'owner_portal_summary',
  'owner_portal_payments',
  'owner_portal_history',
  'owner_portal_profile'
)
WHERE r.code = 'PROPIETARIO'
ON CONFLICT DO NOTHING;

CREATE INDEX IF NOT EXISTS idx_users_role_id ON users(role_id);
CREATE INDEX IF NOT EXISTS idx_permissions_component ON permissions(component_id);
CREATE INDEX IF NOT EXISTS idx_permissions_action ON permissions(action_id);
CREATE INDEX IF NOT EXISTS idx_role_permissions_permission ON role_permissions(permission_id);
CREATE INDEX IF NOT EXISTS idx_menu_options_parent ON menu_options(parent_id);
CREATE INDEX IF NOT EXISTS idx_role_menu_options_menu ON role_menu_options(menu_option_id);

-- Complemento de seguridad/navegación para instalaciones nuevas.
INSERT INTO permission_components (id, code, name, description)
VALUES ('1a67cf70-bf79-4fe4-a869-4d7768937fe1', 'condo_agreements', 'Convenios', 'Convenios notariados y cuotas de cartera vencida')
ON CONFLICT (code) DO NOTHING;
INSERT INTO permissions (id, key, name, description, component_id, action_id)
SELECT substr(md5('permission:condo_agreements.' || a.code), 1, 8) || '-' || substr(md5('permission:condo_agreements.' || a.code), 9, 4) || '-' || substr(md5('permission:condo_agreements.' || a.code), 13, 4) || '-' || substr(md5('permission:condo_agreements.' || a.code), 17, 4) || '-' || substr(md5('permission:condo_agreements.' || a.code), 21, 12),
  'condo_agreements.' || a.code, c.name || ' - ' || a.name, a.description || ' en ' || c.name, c.id, a.id
FROM permission_components c CROSS JOIN permission_actions a WHERE c.code = 'condo_agreements'
ON CONFLICT (key) DO NOTHING;
INSERT INTO menu_options (id, name, label, path, icon, parent_id, sort_order, is_navigation)
SELECT '56c8b4f3-8125-48df-8eaf-af68d44ce778', 'condominium_agreements', 'Convenios', '/condominium/convenios', 'pi-file-edit', mo.id, 87, TRUE
FROM menu_options mo WHERE mo.name = 'condominium'
ON CONFLICT (name) DO NOTHING;
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p ON TRUE JOIN permission_components c ON c.id = p.component_id
WHERE r.code IN ('ADMIN','ADMINISTRADOR') AND c.code = 'condo_agreements' ON CONFLICT DO NOTHING;
INSERT INTO role_menu_options (role_id, menu_option_id)
SELECT r.id, mo.id FROM roles r JOIN menu_options mo ON mo.name = 'condominium_agreements'
WHERE r.code IN ('ADMIN','ADMINISTRADOR') ON CONFLICT DO NOTHING;

-- Pagos adelantados (también se replica en la migración 045 para bases ya existentes).
INSERT INTO permission_actions (id, code, name, description)
VALUES ('c7899c43-5607-4d02-879a-d9feab2158b5', 'detail', 'Ver detalle', 'Consultar el detalle de una operación')
ON CONFLICT (code) DO NOTHING;
INSERT INTO permission_components (id, code, name, description)
VALUES ('2398d358-1e7f-4aa5-bf22-9486c5652853', 'condo_advance_payments', 'Pagos adelantados', 'Registro y aplicación de pagos adelantados')
ON CONFLICT (code) DO NOTHING;
INSERT INTO permissions (id, key, name, description, component_id, action_id)
SELECT substr(md5('permission:condo_advance_payments.' || a.code), 1, 8) || '-' || substr(md5('permission:condo_advance_payments.' || a.code), 9, 4) || '-' || substr(md5('permission:condo_advance_payments.' || a.code), 13, 4) || '-' || substr(md5('permission:condo_advance_payments.' || a.code), 17, 4) || '-' || substr(md5('permission:condo_advance_payments.' || a.code), 21, 12),
  'condo_advance_payments.' || a.code, c.name || ' - ' || a.name, a.description || ' en ' || c.name, c.id, a.id
FROM permission_components c CROSS JOIN permission_actions a
WHERE c.code = 'condo_advance_payments' AND a.code IN ('view','create','detail','upload')
ON CONFLICT (key) DO NOTHING;
INSERT INTO menu_options (id, name, label, path, icon, parent_id, sort_order, is_navigation, is_active)
SELECT '770d173d-7e79-4098-9022-4702e6e0e927', 'condominium_advance_payments', 'Pagos adelantados', '/condominium/pagos-adelantados', 'pi-wallet', mo.id, 88, TRUE, FALSE
FROM menu_options mo WHERE mo.name = 'condominium'
ON CONFLICT (name) DO NOTHING;
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p ON TRUE JOIN permission_components c ON c.id = p.component_id
WHERE r.code IN ('ADMIN','ADMINISTRADOR') AND c.code = 'condo_advance_payments' ON CONFLICT DO NOTHING;
INSERT INTO role_menu_options (role_id, menu_option_id)
SELECT r.id, mo.id FROM roles r JOIN menu_options mo ON mo.name = 'condominium_advance_payments'
WHERE r.code IN ('ADMIN','ADMINISTRADOR') ON CONFLICT DO NOTHING;

-- Configuración de descuentos: reemplaza la navegación de pagos adelantados.
INSERT INTO permission_components (id,code,name,description)
VALUES ('6ab3cf52-d2d9-45fe-aab9-d6c6a02b7933','condo_discount_configurations','Configuración de descuentos','Reserva de saldo a favor para períodos futuros con descuento')
ON CONFLICT (code) DO NOTHING;
INSERT INTO permissions (id,key,name,description,component_id,action_id)
SELECT substr(md5('permission:condo_discount_configurations.'||a.code),1,8)||'-'||substr(md5('permission:condo_discount_configurations.'||a.code),9,4)||'-'||substr(md5('permission:condo_discount_configurations.'||a.code),13,4)||'-'||substr(md5('permission:condo_discount_configurations.'||a.code),17,4)||'-'||substr(md5('permission:condo_discount_configurations.'||a.code),21,12),
       'condo_discount_configurations.'||a.code,c.name||' - '||a.name,a.description||' en '||c.name,c.id,a.id
FROM permission_components c CROSS JOIN permission_actions a
WHERE c.code='condo_discount_configurations' AND a.code IN ('view','create','detail')
ON CONFLICT (key) DO NOTHING;
INSERT INTO menu_options (id,name,label,path,icon,parent_id,sort_order,is_navigation)
SELECT '7dbd72c2-f154-4a6d-a572-e16d548a8527','condominium_discount_configurations','Configuración de descuentos','/condominium/configuracion-descuentos','pi-percentage',mo.id,88,TRUE
FROM menu_options mo WHERE mo.name='condominium'
ON CONFLICT (name) DO NOTHING;
INSERT INTO role_permissions(role_id,permission_id)
SELECT rp.role_id,target.id FROM role_permissions rp JOIN permissions legacy ON legacy.id=rp.permission_id
JOIN permissions target ON target.key='condo_discount_configurations.'||split_part(legacy.key,'.',2)
WHERE legacy.key IN ('condo_advance_payments.view','condo_advance_payments.create','condo_advance_payments.detail') ON CONFLICT DO NOTHING;
INSERT INTO role_menu_options(role_id,menu_option_id)
SELECT rmo.role_id,target.id FROM role_menu_options rmo JOIN menu_options legacy ON legacy.id=rmo.menu_option_id AND legacy.name='condominium_advance_payments'
JOIN menu_options target ON target.name='condominium_discount_configurations' ON CONFLICT DO NOTHING;
INSERT INTO role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM roles r JOIN permissions p ON p.key IN ('condo_discount_configurations.view','condo_discount_configurations.create','condo_discount_configurations.detail')
WHERE r.code IN ('ADMIN','ADMINISTRADOR') ON CONFLICT DO NOTHING;
INSERT INTO role_menu_options(role_id,menu_option_id)
SELECT r.id,m.id FROM roles r JOIN menu_options m ON m.name='condominium_discount_configurations'
WHERE r.code IN ('ADMIN','ADMINISTRADOR') ON CONFLICT DO NOTHING;
-- No se modifica el estado de menús existentes. En una instalación nueva,
-- el menú de pagos adelantados se crea inactivo, como estaba definido
-- originalmente, y puede habilitarse desde RBAC.
