-- Configuracion institucional de la ciudadela/condominio.
-- Estos campos alimentan encabezado de la app y documentos PDF.

ALTER TABLE condo_config
  ADD COLUMN IF NOT EXISTS legal_name VARCHAR(255),
  ADD COLUMN IF NOT EXISTS logo_url TEXT,
  ADD COLUMN IF NOT EXISTS logo_public_id TEXT;
