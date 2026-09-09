-- Agrega identificacion civil/tributaria para propietarios importados desde Excel.
ALTER TABLE condo_owners
  ADD COLUMN IF NOT EXISTS document_number VARCHAR(20);

CREATE INDEX IF NOT EXISTS idx_condo_owners_document_number
  ON condo_owners(document_number);
