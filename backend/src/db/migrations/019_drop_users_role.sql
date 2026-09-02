-- ============================================================
-- Migración 019 — users.role_id como única fuente de rol
-- ============================================================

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

ALTER TABLE users
  ALTER COLUMN role_id SET NOT NULL;

ALTER TABLE users DROP COLUMN IF EXISTS role;

DO $$ BEGIN
  DROP TYPE IF EXISTS user_role;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;
