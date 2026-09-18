-- Configuración de descuentos respaldada exclusivamente por saldo a favor.
-- No convierte adelantos históricos ni registra nuevos pagos.

CREATE TABLE IF NOT EXISTS condo_discount_configurations (
  id                        VARCHAR(36)   PRIMARY KEY,
  owner_id                  VARCHAR(36)   NOT NULL REFERENCES condo_owners(id) ON DELETE RESTRICT,
  periods_total             INTEGER       NOT NULL CHECK (periods_total > 0),
  periods_used              INTEGER       NOT NULL DEFAULT 0 CHECK (periods_used >= 0 AND periods_used <= periods_total),
  base_amount               NUMERIC(12,2) NOT NULL CHECK (base_amount > 0),
  gross_amount              NUMERIC(12,2) NOT NULL CHECK (gross_amount > 0),
  discount_type             VARCHAR(20)   NOT NULL DEFAULT 'NONE' CHECK (discount_type IN ('NONE','PERCENTAGE','FIXED')),
  discount_value            NUMERIC(12,4) NOT NULL DEFAULT 0 CHECK (discount_value >= 0),
  discount_total            NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (discount_total >= 0),
  reserved_amount           NUMERIC(12,2) NOT NULL CHECK (reserved_amount >= 0),
  available_reserved_amount NUMERIC(12,2) NOT NULL CHECK (available_reserved_amount >= 0 AND available_reserved_amount <= reserved_amount),
  notes                     TEXT,
  status                    VARCHAR(30)   NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PARTIALLY_USED','CONSUMED','CANCELLED')),
  created_by                VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by                VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at                TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at                TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CHECK (discount_total <= base_amount),
  CHECK (reserved_amount = gross_amount - discount_total)
);

CREATE TABLE IF NOT EXISTS condo_discount_configuration_reservations (
  id               VARCHAR(36)   PRIMARY KEY,
  configuration_id VARCHAR(36)   NOT NULL REFERENCES condo_discount_configurations(id) ON DELETE RESTRICT,
  balance_id       VARCHAR(36)   NOT NULL REFERENCES condo_owner_balances(id) ON DELETE RESTRICT,
  reserved_amount  NUMERIC(12,2) NOT NULL CHECK (reserved_amount > 0),
  consumed_amount  NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (consumed_amount >= 0 AND consumed_amount <= reserved_amount),
  status           VARCHAR(20)   NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CONSUMED','REVERSED')),
  created_by       VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by       VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE(configuration_id, balance_id)
);

CREATE TABLE IF NOT EXISTS condo_discount_configuration_details (
  id               VARCHAR(36)   PRIMARY KEY,
  configuration_id VARCHAR(36)   NOT NULL REFERENCES condo_discount_configurations(id) ON DELETE RESTRICT,
  payment_id       VARCHAR(36)   NOT NULL REFERENCES aliquot_payments(id) ON DELETE RESTRICT,
  period_id        VARCHAR(36)   NOT NULL REFERENCES condo_expense_periods(id) ON DELETE RESTRICT,
  original_amount  NUMERIC(12,2) NOT NULL CHECK (original_amount >= 0),
  discount_amount  NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  covered_amount   NUMERIC(12,2) NOT NULL CHECK (covered_amount >= 0),
  applied_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  status           VARCHAR(20)   NOT NULL DEFAULT 'COVERED' CHECK (status IN ('COVERED','REVERSED')),
  created_by       VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  updated_by       VARCHAR(36)   REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE(payment_id),
  UNIQUE(configuration_id, period_id),
  CHECK (discount_amount <= original_amount)
);

CREATE TABLE IF NOT EXISTS condo_discount_configuration_reservation_applications (
  id             VARCHAR(36)   PRIMARY KEY,
  detail_id      VARCHAR(36)   NOT NULL REFERENCES condo_discount_configuration_details(id) ON DELETE RESTRICT,
  reservation_id VARCHAR(36)   NOT NULL REFERENCES condo_discount_configuration_reservations(id) ON DELETE RESTRICT,
  amount         NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  created_at     TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE(detail_id, reservation_id)
);

ALTER TABLE aliquot_payments ADD COLUMN IF NOT EXISTS paid_by_discount_configuration BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE aliquot_payments ADD COLUMN IF NOT EXISTS discount_configuration_id VARCHAR(36) REFERENCES condo_discount_configurations(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_discount_configurations_owner_status ON condo_discount_configurations(owner_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_discount_configuration_reservations_config ON condo_discount_configuration_reservations(configuration_id, status);
CREATE INDEX IF NOT EXISTS idx_discount_configuration_details_config ON condo_discount_configuration_details(configuration_id, applied_at DESC);
CREATE INDEX IF NOT EXISTS idx_aliquot_payments_discount_configuration ON aliquot_payments(discount_configuration_id) WHERE paid_by_discount_configuration = TRUE;

DO $$ BEGIN
  CREATE TRIGGER trg_condo_discount_configurations_updated_at BEFORE UPDATE ON condo_discount_configurations FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
  CREATE TRIGGER trg_condo_discount_configuration_reservations_updated_at BEFORE UPDATE ON condo_discount_configuration_reservations FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
  CREATE TRIGGER trg_condo_discount_configuration_details_updated_at BEFORE UPDATE ON condo_discount_configuration_details FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE OR REPLACE FUNCTION pg_temp.rbac_seed_id(seed TEXT) RETURNS VARCHAR AS $$
  SELECT substr(md5(seed),1,8)||'-'||substr(md5(seed),9,4)||'-'||substr(md5(seed),13,4)||'-'||substr(md5(seed),17,4)||'-'||substr(md5(seed),21,12);
$$ LANGUAGE SQL IMMUTABLE;

INSERT INTO permission_components (id, code, name, description)
VALUES (pg_temp.rbac_seed_id('component:condo_discount_configurations'),'condo_discount_configurations','Configuración de descuentos','Reserva de saldo a favor para períodos futuros con descuento')
ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,is_active=TRUE;

INSERT INTO permission_actions (id, code, name, description)
VALUES (pg_temp.rbac_seed_id('action:detail'),'detail','Ver detalle','Consultar el detalle de una operación')
ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,is_active=TRUE;

INSERT INTO permissions (id,key,name,description,component_id,action_id)
SELECT pg_temp.rbac_seed_id('permission:condo_discount_configurations.'||a.code),
       'condo_discount_configurations.'||a.code,c.name||' - '||a.name,a.description||' en '||c.name,c.id,a.id
FROM permission_components c CROSS JOIN permission_actions a
WHERE c.code='condo_discount_configurations' AND a.code IN ('view','create','detail')
ON CONFLICT(key) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,component_id=EXCLUDED.component_id,action_id=EXCLUDED.action_id,is_active=TRUE;

INSERT INTO menu_options (id,name,label,path,icon,parent_id,sort_order,is_navigation)
VALUES (pg_temp.rbac_seed_id('menu:condominium_discount_configurations'),'condominium_discount_configurations','Configuración de descuentos','/condominium/configuracion-descuentos','pi-percentage',pg_temp.rbac_seed_id('menu:condominium'),88,TRUE)
ON CONFLICT(name) DO UPDATE SET label=EXCLUDED.label,path=EXCLUDED.path,icon=EXCLUDED.icon,parent_id=EXCLUDED.parent_id,sort_order=EXCLUDED.sort_order,is_navigation=TRUE,is_active=TRUE;

-- Conserva el acceso de cada rol que ya veía, creaba o detallaba adelantos.
INSERT INTO role_permissions(role_id,permission_id)
SELECT rp.role_id,target.id
FROM role_permissions rp
JOIN permissions legacy ON legacy.id=rp.permission_id
JOIN permissions target ON target.key='condo_discount_configurations.'||split_part(legacy.key,'.',2)
WHERE legacy.key IN ('condo_advance_payments.view','condo_advance_payments.create','condo_advance_payments.detail')
ON CONFLICT DO NOTHING;

INSERT INTO role_menu_options(role_id,menu_option_id)
SELECT rmo.role_id,target.id
FROM role_menu_options rmo
JOIN menu_options legacy ON legacy.id=rmo.menu_option_id AND legacy.name='condominium_advance_payments'
JOIN menu_options target ON target.name='condominium_discount_configurations'
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM roles r JOIN permissions p ON p.key IN ('condo_discount_configurations.view','condo_discount_configurations.create','condo_discount_configurations.detail')
WHERE r.code IN ('ADMIN','ADMINISTRADOR') ON CONFLICT DO NOTHING;
INSERT INTO role_menu_options(role_id,menu_option_id)
SELECT r.id,m.id FROM roles r JOIN menu_options m ON m.name='condominium_discount_configurations'
WHERE r.code IN ('ADMIN','ADMINISTRADOR') ON CONFLICT DO NOTHING;

UPDATE menu_options SET is_active=FALSE WHERE name='condominium_advance_payments';
