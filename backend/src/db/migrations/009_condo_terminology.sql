-- ============================================================
-- Migración 009 — Terminología configurable del módulo
-- Permite mostrar Condominio/Ciudadela/Oficinas y
-- Departamento/Villa/Local sin cambiar columnas técnicas.
-- ============================================================

ALTER TABLE condo_config
  ADD COLUMN IF NOT EXISTS module_label VARCHAR(80) NOT NULL DEFAULT 'Condominio';

ALTER TABLE condo_config
  ADD COLUMN IF NOT EXISTS unit_label VARCHAR(80) NOT NULL DEFAULT 'Departamento';

ALTER TABLE condo_config
  ADD COLUMN IF NOT EXISTS unit_label_short VARCHAR(30) NOT NULL DEFAULT 'Depto.';

ALTER TABLE condo_config
  ADD COLUMN IF NOT EXISTS unit_placeholder VARCHAR(120) NOT NULL DEFAULT 'Ej: 101, A-3';
