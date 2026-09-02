-- Portal de propietarios: vínculo entre co-propietarios y usuarios del sistema.

ALTER TABLE condo_owners
  ADD COLUMN IF NOT EXISTS user_id VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL;

DROP INDEX IF EXISTS idx_condo_owners_user_id;

INSERT INTO roles (id, code, name, description, is_system)
VALUES (
  'de098d18-3dd1-4d87-9118-75479d7b5313',
  'PROPIETARIO',
  'Propietario',
  'Acceso al portal de propietarios para consultar y cargar comprobantes.',
  TRUE
)
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  is_system = TRUE,
  is_active = TRUE;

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

CREATE INDEX IF NOT EXISTS idx_owner_user_links_owner ON owner_user_links(owner_id);

INSERT INTO owner_user_links (user_id, owner_id, is_primary)
SELECT user_id::varchar(36), id::varchar(36), TRUE
FROM condo_owners
WHERE user_id IS NOT NULL
ON CONFLICT (user_id, owner_id) DO NOTHING;
