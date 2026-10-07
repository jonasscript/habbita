-- Perfil fiscal vigente por predio y snapshot fiscal por transacción.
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

ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_profile_id VARCHAR(36);
ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_profile_type VARCHAR(20);
ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_identification_type VARCHAR(20);
ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_identification_number VARCHAR(30);
ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_name VARCHAR(255);
ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_email VARCHAR(255);
ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_phone VARCHAR(30);
ALTER TABLE aliquot_payment_transactions ADD COLUMN IF NOT EXISTS billing_address TEXT;
CREATE INDEX IF NOT EXISTS idx_aliquot_payment_transactions_billing_profile
  ON aliquot_payment_transactions(billing_profile_id);
