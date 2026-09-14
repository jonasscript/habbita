-- Permite que una unidad herede la etiqueta global o use una denominación
-- propia cuando dentro de la misma ciudadela conviven distintos tipos.

ALTER TABLE condo_owners
  ADD COLUMN IF NOT EXISTS unit_label_override VARCHAR(80);
