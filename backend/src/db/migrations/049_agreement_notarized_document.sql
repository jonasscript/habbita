-- El código lo asigna el usuario y el PDF notariado queda asociado al convenio.
-- Las columnas permiten conservar los convenios históricos que no tenían archivo.

ALTER TABLE condo_payment_agreements
  ADD COLUMN IF NOT EXISTS notarized_document_url TEXT,
  ADD COLUMN IF NOT EXISTS notarized_document_public_id VARCHAR(255);
