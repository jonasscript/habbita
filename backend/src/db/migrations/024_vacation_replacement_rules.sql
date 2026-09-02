-- ============================================================
-- Migración 024 — Reglas de reemplazo por vacaciones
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

CREATE INDEX IF NOT EXISTS idx_vacation_replacement_rules_request ON vacation_replacement_rules(vacation_request_id);
CREATE INDEX IF NOT EXISTS idx_vacation_replacement_rules_absent ON vacation_replacement_rules(absent_employee_id);
CREATE INDEX IF NOT EXISTS idx_vacation_replacement_rules_replacement ON vacation_replacement_rules(replacement_employee_id);

DO $$ BEGIN
  CREATE TRIGGER trg_vacation_replacement_rules_updated_at
    BEFORE UPDATE ON vacation_replacement_rules FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN OTHERS THEN NULL; END $$;
