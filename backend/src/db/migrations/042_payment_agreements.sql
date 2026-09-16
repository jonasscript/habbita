-- Convenios de pago de cartera vencida.
-- Las alícuotas incluidas se liquidan legalmente al crear el convenio; la
-- obligación pendiente se conserva en cuotas independientes y auditables.

CREATE TABLE IF NOT EXISTS condo_payment_agreements (
  id                VARCHAR(36)   PRIMARY KEY,
  owner_id          VARCHAR(36)   NOT NULL REFERENCES condo_owners(id) ON DELETE CASCADE,
  agreement_number  VARCHAR(40)   NOT NULL UNIQUE,
  payment_plan_type VARCHAR(20)   NOT NULL CHECK (payment_plan_type IN ('MONTHLY','CUSTOM')),
  total_amount      NUMERIC(12,2) NOT NULL CHECK (total_amount > 0),
  status            VARCHAR(20)   NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','COMPLETED','CANCELLED')),
  notarized_at      DATE          NOT NULL,
  notary_reference  VARCHAR(160),
  notes             TEXT,
  created_by        VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by        VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS condo_payment_agreement_periods (
  id            VARCHAR(36)   PRIMARY KEY,
  agreement_id  VARCHAR(36)   NOT NULL REFERENCES condo_payment_agreements(id) ON DELETE CASCADE,
  payment_id    VARCHAR(36)   NOT NULL REFERENCES aliquot_payments(id) ON DELETE RESTRICT,
  amount        NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (payment_id)
);

CREATE TABLE IF NOT EXISTS condo_payment_agreement_installments (
  id              VARCHAR(36)   PRIMARY KEY,
  agreement_id    VARCHAR(36)   NOT NULL REFERENCES condo_payment_agreements(id) ON DELETE CASCADE,
  installment_no  INTEGER       NOT NULL CHECK (installment_no > 0),
  due_date        DATE          NOT NULL,
  amount          NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  paid_amount     NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
  status          VARCHAR(20)   NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PARTIAL','PAID')),
  created_by      VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by      VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (agreement_id, installment_no)
);

CREATE TABLE IF NOT EXISTS condo_payment_agreement_applications (
  id              VARCHAR(36)   PRIMARY KEY,
  transaction_id  VARCHAR(36)   NOT NULL REFERENCES aliquot_payment_transactions(id) ON DELETE RESTRICT,
  installment_id  VARCHAR(36)   NOT NULL REFERENCES condo_payment_agreement_installments(id) ON DELETE RESTRICT,
  amount          NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  payment_date    DATE          NOT NULL,
  created_by      VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_agreements_owner_status
  ON condo_payment_agreements(owner_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payment_agreement_periods_agreement
  ON condo_payment_agreement_periods(agreement_id);
CREATE INDEX IF NOT EXISTS idx_payment_agreement_installments_priority
  ON condo_payment_agreement_installments(agreement_id, status, due_date, installment_no);
CREATE INDEX IF NOT EXISTS idx_payment_agreement_applications_transaction
  ON condo_payment_agreement_applications(transaction_id);
CREATE INDEX IF NOT EXISTS idx_payment_agreement_applications_installment
  ON condo_payment_agreement_applications(installment_id);

DO $$ BEGIN
  CREATE TRIGGER trg_condo_payment_agreements_updated_at
    BEFORE UPDATE ON condo_payment_agreements FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
  CREATE TRIGGER trg_condo_payment_agreement_installments_updated_at
    BEFORE UPDATE ON condo_payment_agreement_installments FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Catálogo de seguridad y navegación de Convenios.
CREATE OR REPLACE FUNCTION pg_temp.rbac_seed_id(seed TEXT) RETURNS VARCHAR AS $$
  SELECT substr(md5(seed), 1, 8) || '-' || substr(md5(seed), 9, 4) || '-' ||
         substr(md5(seed), 13, 4) || '-' || substr(md5(seed), 17, 4) || '-' || substr(md5(seed), 21, 12);
$$ LANGUAGE SQL IMMUTABLE;

INSERT INTO permission_components (id, code, name, description)
VALUES (pg_temp.rbac_seed_id('component:condo_agreements'), 'condo_agreements', 'Convenios', 'Convenios notariados y cuotas de cartera vencida')
ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, is_active = TRUE;

INSERT INTO permissions (id, key, name, description, component_id, action_id)
SELECT pg_temp.rbac_seed_id('permission:condo_agreements.' || a.code),
       'condo_agreements.' || a.code, c.name || ' - ' || a.name,
       a.description || ' en ' || c.name, c.id, a.id
FROM permission_components c CROSS JOIN permission_actions a
WHERE c.code = 'condo_agreements'
ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description,
  component_id = EXCLUDED.component_id, action_id = EXCLUDED.action_id, is_active = TRUE;

INSERT INTO menu_options (id, name, label, path, icon, parent_id, sort_order, is_navigation)
SELECT pg_temp.rbac_seed_id('menu:condominium_agreements'), 'condominium_agreements', 'Convenios',
       '/condominium/convenios', 'pi-file-edit', pg_temp.rbac_seed_id('menu:condominium'), 87, TRUE
ON CONFLICT (name) DO UPDATE SET label = EXCLUDED.label, path = EXCLUDED.path, icon = EXCLUDED.icon,
  parent_id = EXCLUDED.parent_id, sort_order = EXCLUDED.sort_order, is_navigation = TRUE, is_active = TRUE;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r JOIN permissions p ON TRUE
JOIN permission_components c ON c.id = p.component_id
WHERE r.code IN ('ADMIN', 'ADMINISTRADOR') AND c.code = 'condo_agreements'
ON CONFLICT DO NOTHING;

INSERT INTO role_menu_options (role_id, menu_option_id)
SELECT r.id, mo.id FROM roles r JOIN menu_options mo ON mo.name = 'condominium_agreements'
WHERE r.code IN ('ADMIN', 'ADMINISTRADOR')
ON CONFLICT DO NOTHING;
