-- El nombre de la unidad se resuelve desde condo_config. Este cambio solo
-- modifica el valor por defecto para nuevas configuraciones; no altera las
-- configuraciones existentes ni sus etiquetas personalizadas.

ALTER TABLE condo_config
  ALTER COLUMN unit_label SET DEFAULT 'Unidad';

ALTER TABLE condo_config
  ALTER COLUMN unit_label_short SET DEFAULT 'Unid.';
