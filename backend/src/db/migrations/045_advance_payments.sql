-- Pagos adelantados: son operaciones financieras propias; no se registran
-- como abonos convencionales de una alícuota.
CREATE TABLE IF NOT EXISTS condo_advance_payments (
  id VARCHAR(36) PRIMARY KEY,
  owner_id VARCHAR(36) NOT NULL REFERENCES condo_owners(id) ON DELETE RESTRICT,
  payment_date DATE NOT NULL,
  periods_total INTEGER NOT NULL CHECK (periods_total > 0),
  periods_used INTEGER NOT NULL DEFAULT 0 CHECK (periods_used >= 0 AND periods_used <= periods_total),
  base_amount NUMERIC(12,2) NOT NULL CHECK (base_amount > 0),
  gross_amount NUMERIC(12,2) NOT NULL CHECK (gross_amount > 0),
  discount_type VARCHAR(20) NOT NULL DEFAULT 'NONE' CHECK (discount_type IN ('NONE','PERCENTAGE','FIXED')),
  discount_value NUMERIC(12,4) NOT NULL DEFAULT 0 CHECK (discount_value >= 0),
  discount_total NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (discount_total >= 0),
  final_amount NUMERIC(12,2) NOT NULL CHECK (final_amount >= 0),
  available_amount NUMERIC(12,2) NOT NULL CHECK (available_amount >= 0),
  proof_url TEXT,
  proof_public_id TEXT,
  source_reference VARCHAR(120),
  notes TEXT,
  status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PARTIALLY_USED','CONSUMED','CANCELLED')),
  registered_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (discount_total <= base_amount),
  CHECK (final_amount = gross_amount - discount_total)
);

CREATE TABLE IF NOT EXISTS condo_advance_payment_details (
  id VARCHAR(36) PRIMARY KEY,
  advance_payment_id VARCHAR(36) NOT NULL REFERENCES condo_advance_payments(id) ON DELETE RESTRICT,
  payment_id VARCHAR(36) NOT NULL REFERENCES aliquot_payments(id) ON DELETE RESTRICT,
  period_id VARCHAR(36) NOT NULL REFERENCES condo_expense_periods(id) ON DELETE RESTRICT,
  original_amount NUMERIC(12,2) NOT NULL CHECK (original_amount >= 0),
  discount_amount NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  covered_amount NUMERIC(12,2) NOT NULL CHECK (covered_amount >= 0),
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status VARCHAR(20) NOT NULL DEFAULT 'COVERED' CHECK (status IN ('COVERED','REVERSED')),
  created_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  updated_by VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(payment_id),
  UNIQUE(advance_payment_id, period_id),
  CHECK (discount_amount <= original_amount),
  CHECK (covered_amount = original_amount - discount_amount)
);

ALTER TABLE aliquot_payments ADD COLUMN IF NOT EXISTS paid_by_advance BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE aliquot_payments ADD COLUMN IF NOT EXISTS advance_payment_id VARCHAR(36) REFERENCES condo_advance_payments(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_advance_payments_owner_status ON condo_advance_payments(owner_id, status, payment_date DESC);
CREATE INDEX IF NOT EXISTS idx_advance_payment_details_advance ON condo_advance_payment_details(advance_payment_id);
CREATE INDEX IF NOT EXISTS idx_aliquot_payments_advance ON aliquot_payments(advance_payment_id) WHERE paid_by_advance = TRUE;

DO $$ BEGIN
  CREATE TRIGGER trg_condo_advance_payments_updated_at BEFORE UPDATE ON condo_advance_payments FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
  CREATE TRIGGER trg_condo_advance_payment_details_updated_at BEFORE UPDATE ON condo_advance_payment_details FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Catálogo de seguridad y menú.
CREATE OR REPLACE FUNCTION pg_temp.rbac_seed_id(seed TEXT) RETURNS VARCHAR AS $$
  SELECT substr(md5(seed),1,8)||'-'||substr(md5(seed),9,4)||'-'||substr(md5(seed),13,4)||'-'||substr(md5(seed),17,4)||'-'||substr(md5(seed),21,12);
$$ LANGUAGE SQL IMMUTABLE;
INSERT INTO permission_components (id, code, name, description)
VALUES (pg_temp.rbac_seed_id('component:condo_advance_payments'),'condo_advance_payments','Pagos adelantados','Registro y aplicación de pagos adelantados')
ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name, description=EXCLUDED.description, is_active=TRUE;
INSERT INTO permission_actions (id, code, name, description)
VALUES (pg_temp.rbac_seed_id('action:detail'),'detail','Ver detalle','Consultar el detalle de una operación')
ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name, description=EXCLUDED.description, is_active=TRUE;
INSERT INTO permissions (id,key,name,description,component_id,action_id)
SELECT pg_temp.rbac_seed_id('permission:condo_advance_payments.'||a.code), 'condo_advance_payments.'||a.code, c.name||' - '||a.name, a.description||' en '||c.name, c.id,a.id
FROM permission_components c CROSS JOIN permission_actions a
WHERE c.code='condo_advance_payments' AND a.code IN ('view','create','detail','upload')
ON CONFLICT(key) DO UPDATE SET name=EXCLUDED.name, description=EXCLUDED.description, component_id=EXCLUDED.component_id, action_id=EXCLUDED.action_id, is_active=TRUE;
INSERT INTO menu_options (id,name,label,path,icon,parent_id,sort_order,is_navigation)
VALUES (pg_temp.rbac_seed_id('menu:condominium_advance_payments'),'condominium_advance_payments','Pagos adelantados','/condominium/pagos-adelantados','pi-wallet',pg_temp.rbac_seed_id('menu:condominium'),88,TRUE)
ON CONFLICT(name) DO UPDATE SET label=EXCLUDED.label,path=EXCLUDED.path,icon=EXCLUDED.icon,parent_id=EXCLUDED.parent_id,sort_order=EXCLUDED.sort_order,is_navigation=TRUE,is_active=TRUE;
INSERT INTO role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM roles r JOIN permissions p ON TRUE JOIN permission_components c ON c.id=p.component_id
WHERE r.code IN ('ADMIN','ADMINISTRADOR') AND c.code='condo_advance_payments' ON CONFLICT DO NOTHING;
INSERT INTO role_menu_options(role_id,menu_option_id)
SELECT r.id,m.id FROM roles r JOIN menu_options m ON m.name='condominium_advance_payments'
WHERE r.code IN ('ADMIN','ADMINISTRADOR') ON CONFLICT DO NOTHING;
