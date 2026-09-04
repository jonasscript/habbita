-- Persistencia, configuracion, permisos y menu para rate limit de APIs.

CREATE OR REPLACE FUNCTION pg_temp.api_rate_limit_seed_id(seed TEXT)
RETURNS VARCHAR AS $$
  SELECT substr(md5(seed), 1, 8) || '-' ||
         substr(md5(seed), 9, 4) || '-' ||
         substr(md5(seed), 13, 4) || '-' ||
         substr(md5(seed), 17, 4) || '-' ||
         substr(md5(seed), 21, 12);
$$ LANGUAGE SQL IMMUTABLE;

CREATE TABLE IF NOT EXISTS api_rate_limit_settings (
  id                VARCHAR(36) NOT NULL PRIMARY KEY DEFAULT 'default',
  enabled           BOOLEAN     NOT NULL DEFAULT TRUE,
  window_minutes    INT         NOT NULL DEFAULT 15 CHECK (window_minutes BETWEEN 1 AND 1440),
  general_max       INT         NOT NULL DEFAULT 300 CHECK (general_max BETWEEN 1 AND 100000),
  auth_max          INT         NOT NULL DEFAULT 60 CHECK (auth_max BETWEEN 1 AND 100000),
  sensitive_max     INT         NOT NULL DEFAULT 60 CHECK (sensitive_max BETWEEN 1 AND 100000),
  upload_max        INT         NOT NULL DEFAULT 20 CHECK (upload_max BETWEEN 1 AND 100000),
  block_minutes     INT         NOT NULL DEFAULT 15 CHECK (block_minutes BETWEEN 1 AND 1440),
  retention_days    INT         NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 1 AND 365),
  updated_by        VARCHAR(36) REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO api_rate_limit_settings (id)
VALUES ('default')
ON CONFLICT (id) DO NOTHING;

DO $$ BEGIN
  CREATE TRIGGER trg_api_rate_limit_settings_updated_at
    BEFORE UPDATE ON api_rate_limit_settings FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS api_rate_limit_events (
  id                  VARCHAR(36) NOT NULL PRIMARY KEY,
  ip_address          INET        NOT NULL,
  rule                VARCHAR(20) NOT NULL CHECK (rule IN ('general', 'auth', 'sensitive', 'upload', 'manual')),
  method              VARCHAR(10),
  path                VARCHAR(500),
  request_count       INT,
  limit_value         INT,
  window_seconds      INT,
  retry_after_seconds INT,
  user_agent          TEXT,
  request_id          VARCHAR(80),
  reason              VARCHAR(80),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_api_rate_limit_events_lookup
  ON api_rate_limit_events(ip_address, rule, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_api_rate_limit_events_created_at
  ON api_rate_limit_events(created_at);

CREATE TABLE IF NOT EXISTS api_rate_limit_blocks (
  id            VARCHAR(36) NOT NULL PRIMARY KEY,
  ip_address    INET        NOT NULL,
  rule          VARCHAR(20) NOT NULL CHECK (rule IN ('general', 'auth', 'sensitive', 'upload', 'manual')),
  blocked_until TIMESTAMPTZ NOT NULL,
  reason        VARCHAR(80),
  request_count INT,
  limit_value   INT,
  path          VARCHAR(500),
  method        VARCHAR(10),
  user_agent    TEXT,
  request_id    VARCHAR(80),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (ip_address, rule)
);

CREATE INDEX IF NOT EXISTS idx_api_rate_limit_blocks_active
  ON api_rate_limit_blocks(ip_address, rule, blocked_until);

DO $$ BEGIN
  CREATE TRIGGER trg_api_rate_limit_blocks_updated_at
    BEFORE UPDATE ON api_rate_limit_blocks FOR EACH ROW EXECUTE PROCEDURE set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

INSERT INTO permission_components (id, code, name, description)
VALUES (
  pg_temp.api_rate_limit_seed_id('component:api_rate_limits'),
  'api_rate_limits',
  'Rate limit de APIs',
  'Auditoria, bloqueos de IP y configuracion de limites de APIs'
)
ON CONFLICT (code) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  is_active = TRUE;

INSERT INTO permissions (id, key, name, description, component_id, action_id)
SELECT pg_temp.api_rate_limit_seed_id('permission:api_rate_limits.' || a.code),
       'api_rate_limits.' || a.code,
       'Rate limit de APIs - ' || a.name,
       a.description || ' en Rate limit de APIs',
       c.id,
       a.id
FROM permission_components c
JOIN permission_actions a ON a.code IN ('view', 'create', 'update', 'delete')
WHERE c.code = 'api_rate_limits'
ON CONFLICT (key) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  component_id = EXCLUDED.component_id,
  action_id = EXCLUDED.action_id,
  is_active = TRUE;

INSERT INTO menu_options (id, name, label, path, icon, parent_id, sort_order, is_navigation)
SELECT pg_temp.api_rate_limit_seed_id('menu:security_api_rate_limits'),
       'security_api_rate_limits',
       'Rate limit APIs',
       '/security/api-rate-limits',
       'pi-ban',
       parent.id,
       107,
       TRUE
FROM menu_options parent
WHERE parent.name = 'security'
ON CONFLICT (name) DO UPDATE SET
  label = EXCLUDED.label,
  path = EXCLUDED.path,
  icon = EXCLUDED.icon,
  parent_id = EXCLUDED.parent_id,
  sort_order = EXCLUDED.sort_order,
  is_navigation = EXCLUDED.is_navigation,
  is_active = TRUE;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code = 'ADMIN'
  AND p.key LIKE 'api_rate_limits.%'
ON CONFLICT DO NOTHING;

INSERT INTO role_menu_options (role_id, menu_option_id)
SELECT r.id, mo.id
FROM roles r
JOIN menu_options mo ON mo.name = 'security_api_rate_limits'
WHERE r.code = 'ADMIN'
ON CONFLICT DO NOTHING;
