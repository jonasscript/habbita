const { Router } = require('express');
const { z } = require('zod');
const { query, getClient } = require('../../config/db');
const AppError = require('../../utils/AppError');
const { success } = require('../../utils/response');
const { newId } = require('../../utils/id');
const { sqlFragment, sqlIdentifier } = require('../../utils/sql-security');
const { authenticate, authorizeAdmin, authorizePermission } = require('../../middleware/auth.middleware');
const {
  createOrUpdateApiRateLimitBlock,
  getApiRateLimitSettings,
  invalidateApiRateLimitBlockCache,
  resetApiRateLimitSettings,
  updateApiRateLimitSettings,
} = require('../../services/api-rate-limit.service');
const {
  getLoginSecuritySettings,
  resetLoginSecuritySettings,
  updateLoginSecuritySettings,
} = require('../../services/auth-attempts.service');
const {
  buildMenuTree,
  getMenuForRole,
  invalidateRbacCache,
} = require('../../services/rbac.service');

const router = Router();

router.use(authenticate);

const codeSchema = z.string().trim().min(2).max(80).regex(/^[A-Z0-9_]+$/);
const catalogCodeSchema = z.string().trim().min(2).max(80).regex(/^[a-z0-9_]+$/);
const uuidString = z.string().min(1).max(36);
const optionalText = z.string().trim().max(255).optional().nullable();

const roleSchema = z.object({
  code: codeSchema,
  name: z.string().trim().min(2).max(100),
  description: optionalText,
  isActive: z.boolean().optional(),
});

const catalogSchema = z.object({
  code: catalogCodeSchema,
  name: z.string().trim().min(2).max(120),
  description: optionalText,
  isActive: z.boolean().optional(),
});

const permissionSchema = z.object({
  key: z.string().trim().min(4).max(150).regex(/^[a-z0-9_]+\.[a-z0-9_]+$/).optional(),
  name: z.string().trim().min(2).max(150),
  description: optionalText,
  componentId: uuidString,
  actionId: uuidString,
  isActive: z.boolean().optional(),
});

const menuSchema = z.object({
  name: z.string().trim().min(2).max(100).regex(/^[a-z0-9_]+$/),
  label: z.string().trim().min(2).max(100),
  path: z.string().trim().max(255).optional().nullable(),
  icon: z.string().trim().max(50).optional().nullable(),
  parentId: uuidString.optional().nullable(),
  sortOrder: z.coerce.number().int().min(0).optional(),
  isActive: z.boolean().optional(),
  isNavigation: z.boolean().optional(),
});

const idsSchema = z.object({
  ids: z.array(uuidString).default([]),
});
const emptyToUndefined = value => value === '' ? undefined : value;
const loginSecuritySettingsSchema = z.object({
  maxFailedAttempts: z.coerce.number().int().min(1).max(20),
  windowMinutes: z.coerce.number().int().min(1).max(1440),
  lockoutMinutes: z.coerce.number().int().min(1).max(1440),
  retentionDays: z.coerce.number().int().min(1).max(365),
});
const loginAttemptsFilterSchema = z.object({
  scope: z.preprocess(emptyToUndefined, z.enum(['admin', 'owner']).optional()),
  email: z.preprocess(emptyToUndefined, z.string().trim().max(255).optional()),
  ip: z.preprocess(emptyToUndefined, z.string().trim().max(80).optional()),
  success: z.enum(['all', 'true', 'false']).optional().default('all'),
  dateFrom: z.preprocess(emptyToUndefined, z.string().trim().max(30).optional()),
  dateTo: z.preprocess(emptyToUndefined, z.string().trim().max(30).optional()),
  limit: z.coerce.number().int().min(1).max(500).optional().default(100),
  offset: z.coerce.number().int().min(0).optional().default(0),
});
const loginLockoutsFilterSchema = z.object({
  scope: z.preprocess(emptyToUndefined, z.enum(['admin', 'owner']).optional()),
  email: z.preprocess(emptyToUndefined, z.string().trim().max(255).optional()),
  ip: z.preprocess(emptyToUndefined, z.string().trim().max(80).optional()),
  activeOnly: z.enum(['true', 'false']).optional().default('true'),
});
const apiRateLimitSettingsSchema = z.object({
  enabled: z.boolean(),
  windowMinutes: z.coerce.number().int().min(1).max(1440),
  generalMax: z.coerce.number().int().min(1).max(100000),
  authMax: z.coerce.number().int().min(1).max(100000),
  sensitiveMax: z.coerce.number().int().min(1).max(100000),
  uploadMax: z.coerce.number().int().min(1).max(100000),
  blockMinutes: z.coerce.number().int().min(1).max(1440),
  retentionDays: z.coerce.number().int().min(1).max(365),
});
const apiRateLimitFilterSchema = z.object({
  rule: z.preprocess(emptyToUndefined, z.enum(['general', 'auth', 'sensitive', 'upload', 'manual']).optional()),
  ip: z.preprocess(emptyToUndefined, z.string().trim().max(80).optional()),
  path: z.preprocess(emptyToUndefined, z.string().trim().max(255).optional()),
  dateFrom: z.preprocess(emptyToUndefined, z.string().trim().max(30).optional()),
  dateTo: z.preprocess(emptyToUndefined, z.string().trim().max(30).optional()),
  limit: z.coerce.number().int().min(1).max(500).optional().default(100),
  offset: z.coerce.number().int().min(0).optional().default(0),
});
const apiRateLimitBlocksFilterSchema = z.object({
  rule: z.preprocess(emptyToUndefined, z.enum(['general', 'auth', 'sensitive', 'upload', 'manual']).optional()),
  ip: z.preprocess(emptyToUndefined, z.string().trim().max(80).optional()),
  activeOnly: z.enum(['true', 'false']).optional().default('true'),
});
const apiRateLimitManualBlockSchema = z.object({
  ipAddress: z.string().trim().min(3).max(80),
  rule: z.enum(['general', 'auth', 'sensitive', 'upload', 'manual']).default('manual'),
  blockMinutes: z.coerce.number().int().min(1).max(1440),
  reason: z.string().trim().min(3).max(80).default('MANUAL_BLOCK'),
});

function roleSelect() {
  return `SELECT r.*,
            COUNT(DISTINCT u.id)::int AS user_count,
            COUNT(DISTINCT rp.permission_id)::int AS permission_count,
            COUNT(DISTINCT rmo.menu_option_id)::int AS menu_count
          FROM roles r
          LEFT JOIN users u ON u.role_id = r.id
          LEFT JOIN role_permissions rp ON rp.role_id = r.id
          LEFT JOIN role_menu_options rmo ON rmo.role_id = r.id
          GROUP BY r.id`;
}

function forbidSystemRoleMutation(role) {
  if (role?.code === 'ADMIN') {
    throw new AppError('El rol ADMIN no se puede modificar ni desactivar', 400);
  }
}

async function getRoleOrFail(roleId) {
  const { rows } = await query('SELECT * FROM roles WHERE id = $1', [roleId]);
  if (!rows[0]) throw new AppError('Rol no encontrado', 404);
  return rows[0];
}

async function replaceRoleLinks(client, table, roleId, column, ids) {
  const safeTable = sqlIdentifier(table, ['role_permissions', 'role_menu_options']);
  const safeColumn = sqlIdentifier(column, ['permission_id', 'menu_option_id']);
  await client.query(`DELETE FROM ${safeTable} WHERE role_id = $1`, [roleId]);
  for (const id of ids) {
    await client.query(
      `INSERT INTO ${safeTable} (role_id, ${safeColumn}) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [roleId, id]
    );
  }
}

function addFilter(filters, clauses, params, sql, value) {
  if (value === undefined || value === null || value === '') return;
  params.push(value);
  clauses.push(sqlFragment(sql).replace('?', `$${params.length}`));
}

function loginAttemptSelectSql() {
  return `SELECT id, scope, email_normalized AS "emailNormalized",
                 host(ip_address) AS "ipAddress", user_agent AS "userAgent",
                 success, reason, request_id AS "requestId", created_at AS "createdAt"
          FROM login_attempts`;
}

function apiRateLimitEventSelectSql() {
  return `SELECT id, host(ip_address) AS "ipAddress", rule, method, path,
                 request_count AS "requestCount", limit_value AS "limitValue",
                 window_seconds AS "windowSeconds", retry_after_seconds AS "retryAfterSeconds",
                 user_agent AS "userAgent", request_id AS "requestId",
                 reason, created_at AS "createdAt"
          FROM api_rate_limit_events`;
}

function apiRateLimitBlockSelectSql() {
  return `SELECT id, host(ip_address) AS "ipAddress", rule,
                 blocked_until AS "blockedUntil",
                 GREATEST(0, CEIL(EXTRACT(EPOCH FROM (blocked_until - NOW()))))::int AS "retryAfterSeconds",
                 reason, request_count AS "requestCount", limit_value AS "limitValue",
                 path, method, user_agent AS "userAgent", request_id AS "requestId",
                 created_at AS "createdAt", updated_at AS "updatedAt"
          FROM api_rate_limit_blocks`;
}

// ── Menú del usuario autenticado ──────────────────────────────
router.get('/menu/me', async (req, res) => {
  const menu = await getMenuForRole(req.user.role_id, req.user.role_code);
  success(res, menu);
});

// ── Roles ────────────────────────────────────────────────────
router.get('/roles', authorizeAdmin(), async (_req, res) => {
  const { rows } = await query(`${roleSelect()} ORDER BY r.is_system DESC, r.name ASC`);
  success(res, rows);
});

router.get('/roles/statistics/all', authorizeAdmin(), async (_req, res) => {
  const { rows } = await query(`${roleSelect()} ORDER BY r.name ASC`);
  success(res, rows);
});

router.post('/roles', authorizeAdmin(), async (req, res) => {
  const data = roleSchema.parse(req.body);
  const { rows } = await query(
    `INSERT INTO roles (id, code, name, description, is_system, is_active)
     VALUES ($1, $2, $3, $4, FALSE, $5)
     RETURNING *`,
    [newId(), data.code, data.name, data.description || null, data.isActive ?? true]
  );
  invalidateRbacCache();
  success(res, rows[0], 201, 'Rol creado');
});

router.put('/roles/:roleId', authorizeAdmin(), async (req, res) => {
  const data = roleSchema.partial().refine(d => Object.keys(d).length > 0, {
    message: 'Debe enviar al menos un campo',
  }).parse(req.body);
  const role = await getRoleOrFail(req.params.roleId);
  if (role.code === 'ADMIN' && (data.code || data.isActive === false)) forbidSystemRoleMutation(role);

  const { rows } = await query(
    `UPDATE roles
     SET code = COALESCE($1, code),
         name = COALESCE($2, name),
         description = COALESCE($3, description),
         is_active = COALESCE($4, is_active)
     WHERE id = $5
     RETURNING *`,
    [data.code || null, data.name || null, data.description ?? null, data.isActive ?? null, req.params.roleId]
  );
  invalidateRbacCache();
  success(res, rows[0], 200, 'Rol actualizado');
});

router.delete('/roles/:roleId', authorizeAdmin(), async (req, res) => {
  const role = await getRoleOrFail(req.params.roleId);
  forbidSystemRoleMutation(role);
  const users = await query('SELECT COUNT(*)::int AS total FROM users WHERE role_id = $1', [role.id]);
  if ((users.rows[0]?.total || 0) > 0) {
    throw new AppError('No se puede desactivar un rol con usuarios asignados', 400);
  }
  const { rows } = await query(
    'UPDATE roles SET is_active = FALSE WHERE id = $1 RETURNING *',
    [role.id]
  );
  invalidateRbacCache();
  success(res, rows[0], 200, 'Rol desactivado');
});

router.get('/roles/:roleId/users', authorizeAdmin(), async (req, res) => {
  const { rows } = await query(
    `SELECT u.id, u.email, u.is_active, u.created_at, u.updated_at
     FROM users u
     WHERE u.role_id = $1
     ORDER BY u.email ASC`,
    [req.params.roleId]
  );
  success(res, rows);
});

router.get('/roles/:roleId/available-users', authorizeAdmin(), async (req, res) => {
  const { rows } = await query(
    `SELECT u.id, u.email, u.is_active, u.created_at, u.updated_at,
            r.code AS current_role_code, r.name AS current_role_name
     FROM users u
     LEFT JOIN roles r ON r.id = u.role_id
     WHERE u.role_id IS DISTINCT FROM $1
     ORDER BY u.email ASC`,
    [req.params.roleId]
  );
  success(res, rows);
});

router.post('/roles/assign', authorizeAdmin(), async (req, res) => {
  const data = z.object({ userId: uuidString, roleId: uuidString }).parse(req.body);
  const role = await getRoleOrFail(data.roleId);
  if (!role.is_active) throw new AppError('No se puede asignar un rol inactivo', 400);
  const { rows } = await query(
    `UPDATE users
     SET role_id = $1, updated_by = $2
     WHERE id = $3
     RETURNING id, email, role_id`,
    [role.id, req.user.id, data.userId]
  );
  if (!rows[0]) throw new AppError('Usuario no encontrado', 404);
  invalidateRbacCache(data.userId);
  success(res, rows[0], 200, 'Rol asignado');
});

// ── Permisos por rol ─────────────────────────────────────────
router.get('/roles/:roleId/permissions', authorizeAdmin(), async (req, res) => {
  await getRoleOrFail(req.params.roleId);
  const { rows } = await query(
    `SELECT p.*, pc.code AS component_code, pc.name AS component_name,
            pa.code AS action_code, pa.name AS action_name
     FROM role_permissions rp
     JOIN permissions p ON p.id = rp.permission_id
     JOIN permission_components pc ON pc.id = p.component_id
     JOIN permission_actions pa ON pa.id = p.action_id
     WHERE rp.role_id = $1
     ORDER BY pc.name ASC, pa.name ASC`,
    [req.params.roleId]
  );
  success(res, rows);
});

router.put('/roles/:roleId/permissions', authorizeAdmin(), async (req, res) => {
  const role = await getRoleOrFail(req.params.roleId);
  if (role.code === 'ADMIN') throw new AppError('ADMIN siempre tiene todos los permisos', 400);
  const { ids } = idsSchema.parse(req.body);
  const client = await getClient();
  try {
    await client.query('BEGIN');
    await replaceRoleLinks(client, 'role_permissions', role.id, 'permission_id', ids);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  invalidateRbacCache();
  success(res, ids, 200, 'Permisos del rol actualizados');
});

router.get('/roles/:roleId/menu-options', authorizeAdmin(), async (req, res) => {
  const role = await getRoleOrFail(req.params.roleId);
  success(res, await getMenuForRole(role.id, role.code));
});

router.put('/roles/:roleId/menu-options', authorizeAdmin(), async (req, res) => {
  const role = await getRoleOrFail(req.params.roleId);
  if (role.code === 'ADMIN') throw new AppError('ADMIN siempre tiene todo el menú', 400);
  const { ids } = idsSchema.parse(req.body);
  const client = await getClient();
  try {
    await client.query('BEGIN');
    await replaceRoleLinks(client, 'role_menu_options', role.id, 'menu_option_id', ids);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  success(res, ids, 200, 'Menú del rol actualizado');
});

// ── Catálogos de permisos ────────────────────────────────────
router.get('/permission-components', authorizeAdmin(), async (_req, res) => {
  const { rows } = await query('SELECT * FROM permission_components ORDER BY name ASC');
  success(res, rows);
});

router.post('/permission-components', authorizeAdmin(), async (req, res) => {
  const data = catalogSchema.parse(req.body);
  const { rows } = await query(
    `INSERT INTO permission_components (id, code, name, description, is_active)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [newId(), data.code, data.name, data.description || null, data.isActive ?? true]
  );
  invalidateRbacCache();
  success(res, rows[0], 201, 'Componente creado');
});

router.put('/permission-components/:id', authorizeAdmin(), async (req, res) => {
  const data = catalogSchema.partial().parse(req.body);
  const { rows } = await query(
    `UPDATE permission_components
     SET code = COALESCE($1, code), name = COALESCE($2, name),
         description = COALESCE($3, description), is_active = COALESCE($4, is_active)
     WHERE id = $5 RETURNING *`,
    [data.code || null, data.name || null, data.description ?? null, data.isActive ?? null, req.params.id]
  );
  if (!rows[0]) throw new AppError('Componente no encontrado', 404);
  invalidateRbacCache();
  success(res, rows[0], 200, 'Componente actualizado');
});

router.delete('/permission-components/:id', authorizeAdmin(), async (req, res) => {
  const { rows } = await query(
    'UPDATE permission_components SET is_active = FALSE WHERE id = $1 RETURNING *',
    [req.params.id]
  );
  if (!rows[0]) throw new AppError('Componente no encontrado', 404);
  invalidateRbacCache();
  success(res, rows[0], 200, 'Componente desactivado');
});

router.get('/permission-actions', authorizeAdmin(), async (_req, res) => {
  const { rows } = await query('SELECT * FROM permission_actions ORDER BY name ASC');
  success(res, rows);
});

router.post('/permission-actions', authorizeAdmin(), async (req, res) => {
  const data = catalogSchema.parse(req.body);
  const { rows } = await query(
    `INSERT INTO permission_actions (id, code, name, description, is_active)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [newId(), data.code, data.name, data.description || null, data.isActive ?? true]
  );
  invalidateRbacCache();
  success(res, rows[0], 201, 'Acción creada');
});

router.put('/permission-actions/:id', authorizeAdmin(), async (req, res) => {
  const data = catalogSchema.partial().parse(req.body);
  const { rows } = await query(
    `UPDATE permission_actions
     SET code = COALESCE($1, code), name = COALESCE($2, name),
         description = COALESCE($3, description), is_active = COALESCE($4, is_active)
     WHERE id = $5 RETURNING *`,
    [data.code || null, data.name || null, data.description ?? null, data.isActive ?? null, req.params.id]
  );
  if (!rows[0]) throw new AppError('Acción no encontrada', 404);
  invalidateRbacCache();
  success(res, rows[0], 200, 'Acción actualizada');
});

router.delete('/permission-actions/:id', authorizeAdmin(), async (req, res) => {
  const { rows } = await query(
    'UPDATE permission_actions SET is_active = FALSE WHERE id = $1 RETURNING *',
    [req.params.id]
  );
  if (!rows[0]) throw new AppError('Acción no encontrada', 404);
  invalidateRbacCache();
  success(res, rows[0], 200, 'Acción desactivada');
});

// ── Permisos ─────────────────────────────────────────────────
router.get('/permissions', authorizeAdmin(), async (_req, res) => {
  const { rows } = await query(
    `SELECT p.*, pc.code AS component_code, pc.name AS component_name,
            pa.code AS action_code, pa.name AS action_name,
            COALESCE(json_agg(json_build_object('role_id', r.id, 'role_code', r.code, 'role_name', r.name))
              FILTER (WHERE r.id IS NOT NULL), '[]') AS assigned_roles
     FROM permissions p
     JOIN permission_components pc ON pc.id = p.component_id
     JOIN permission_actions pa ON pa.id = p.action_id
     LEFT JOIN role_permissions rp ON rp.permission_id = p.id
     LEFT JOIN roles r ON r.id = rp.role_id
     GROUP BY p.id, pc.id, pa.id
     ORDER BY pc.name ASC, pa.name ASC`
  );
  success(res, rows);
});

router.post('/permissions', authorizeAdmin(), async (req, res) => {
  const data = permissionSchema.parse(req.body);
  const catalogs = await query(
    `SELECT pc.code AS component_code, pa.code AS action_code
     FROM permission_components pc
     CROSS JOIN permission_actions pa
     WHERE pc.id = $1 AND pa.id = $2`,
    [data.componentId, data.actionId]
  );
  if (!catalogs.rows[0]) throw new AppError('Componente o acción inválidos', 400);
  const key = data.key || `${catalogs.rows[0].component_code}.${catalogs.rows[0].action_code}`;
  const { rows } = await query(
    `INSERT INTO permissions (id, key, name, description, component_id, action_id, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [newId(), key, data.name, data.description || null, data.componentId, data.actionId, data.isActive ?? true]
  );
  invalidateRbacCache();
  success(res, rows[0], 201, 'Permiso creado');
});

router.put('/permissions/:id', authorizeAdmin(), async (req, res) => {
  const data = permissionSchema.partial().parse(req.body);
  const { rows } = await query(
    `UPDATE permissions
     SET key = COALESCE($1, key), name = COALESCE($2, name),
         description = COALESCE($3, description),
         component_id = COALESCE($4, component_id),
         action_id = COALESCE($5, action_id),
         is_active = COALESCE($6, is_active)
     WHERE id = $7 RETURNING *`,
    [
      data.key || null,
      data.name || null,
      data.description ?? null,
      data.componentId || null,
      data.actionId || null,
      data.isActive ?? null,
      req.params.id,
    ]
  );
  if (!rows[0]) throw new AppError('Permiso no encontrado', 404);
  invalidateRbacCache();
  success(res, rows[0], 200, 'Permiso actualizado');
});

router.delete('/permissions/:id', authorizeAdmin(), async (req, res) => {
  const { rows } = await query(
    'UPDATE permissions SET is_active = FALSE WHERE id = $1 RETURNING *',
    [req.params.id]
  );
  if (!rows[0]) throw new AppError('Permiso no encontrado', 404);
  invalidateRbacCache();
  success(res, rows[0], 200, 'Permiso desactivado');
});

// ── Opciones de menú ─────────────────────────────────────────
router.get('/menu-options', authorizeAdmin(), async (_req, res) => {
  const { rows } = await query('SELECT * FROM menu_options ORDER BY sort_order ASC, label ASC');
  success(res, rows);
});

router.get('/menu-options/hierarchy', authorizeAdmin(), async (_req, res) => {
  const { rows } = await query('SELECT * FROM menu_options ORDER BY sort_order ASC, label ASC');
  success(res, buildMenuTree(rows));
});

router.post('/menu-options', authorizeAdmin(), async (req, res) => {
  const data = menuSchema.parse(req.body);
  const { rows } = await query(
    `INSERT INTO menu_options (id, name, label, path, icon, parent_id, sort_order, is_active, is_navigation)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [
      newId(), data.name, data.label, data.path || null, data.icon || null,
      data.parentId || null, data.sortOrder ?? 0, data.isActive ?? true,
      data.isNavigation ?? true,
    ]
  );
  success(res, rows[0], 201, 'Opción de menú creada');
});

router.put('/menu-options/:id', authorizeAdmin(), async (req, res) => {
  const data = menuSchema.partial().parse(req.body);
  const { rows } = await query(
    `UPDATE menu_options
     SET name = COALESCE($1, name), label = COALESCE($2, label),
         path = COALESCE($3, path), icon = COALESCE($4, icon),
         parent_id = CASE WHEN $5 THEN $6 ELSE parent_id END,
         sort_order = COALESCE($7, sort_order),
         is_active = COALESCE($8, is_active),
         is_navigation = COALESCE($9, is_navigation)
     WHERE id = $10 RETURNING *`,
    [
      data.name || null,
      data.label || null,
      data.path ?? null,
      data.icon ?? null,
      Object.prototype.hasOwnProperty.call(data, 'parentId'),
      data.parentId || null,
      data.sortOrder ?? null,
      data.isActive ?? null,
      data.isNavigation ?? null,
      req.params.id,
    ]
  );
  if (!rows[0]) throw new AppError('Opción de menú no encontrada', 404);
  success(res, rows[0], 200, 'Opción de menú actualizada');
});

router.delete('/menu-options/:id', authorizeAdmin(), async (req, res) => {
  const { rows } = await query(
    'UPDATE menu_options SET is_active = FALSE WHERE id = $1 RETURNING *',
    [req.params.id]
  );
  if (!rows[0]) throw new AppError('Opción de menú no encontrada', 404);
  success(res, rows[0], 200, 'Opción de menú desactivada');
});

// ── Intentos de login ────────────────────────────────────────
router.get('/login-security/settings', authorizePermission('login_attempts.view'), async (_req, res) => {
  success(res, await getLoginSecuritySettings());
});

router.put('/login-security/settings', authorizePermission('login_attempts.update'), async (req, res) => {
  const data = loginSecuritySettingsSchema.parse(req.body);
  success(res, await updateLoginSecuritySettings(data, req.user.id), 200, 'Configuración actualizada');
});

router.post('/login-security/settings/reset', authorizePermission('login_attempts.update'), async (req, res) => {
  success(res, await resetLoginSecuritySettings(req.user.id), 200, 'Configuración restablecida');
});

router.get('/login-security/attempts', authorizePermission('login_attempts.view'), async (req, res) => {
  const filters = loginAttemptsFilterSchema.parse(req.query);
  const clauses = [];
  const params = [];

  addFilter(filters, clauses, params, 'scope = ?', filters.scope);
  addFilter(filters, clauses, params, 'email_normalized ILIKE ?', filters.email ? `%${filters.email.toLowerCase()}%` : '');
  addFilter(filters, clauses, params, 'host(ip_address) ILIKE ?', filters.ip ? `%${filters.ip}%` : '');
  if (filters.success !== 'all') addFilter(filters, clauses, params, 'success = ?', filters.success === 'true');
  addFilter(filters, clauses, params, 'created_at >= ?::timestamptz', filters.dateFrom);
  addFilter(filters, clauses, params, 'created_at <= ?::timestamptz', filters.dateTo);

  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const countRes = await query(`SELECT COUNT(*)::int AS total FROM login_attempts ${whereSql}`, params);
  params.push(filters.limit, filters.offset);
  const rowsRes = await query(
    `${loginAttemptSelectSql()}
     ${whereSql}
     ORDER BY created_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  success(res, { attempts: rowsRes.rows, total: countRes.rows[0]?.total || 0 });
});

router.get('/login-security/attempts/:id', authorizePermission('login_attempts.view'), async (req, res) => {
  const { rows } = await query(
    `${loginAttemptSelectSql()} WHERE id = $1`,
    [req.params.id]
  );
  if (!rows[0]) throw new AppError('Intento de login no encontrado', 404);
  success(res, rows[0]);
});

router.delete('/login-security/attempts/:id', authorizePermission('login_attempts.delete'), async (req, res) => {
  const { rows } = await query(
    'DELETE FROM login_attempts WHERE id = $1 RETURNING id',
    [req.params.id]
  );
  if (!rows[0]) throw new AppError('Intento de login no encontrado', 404);
  success(res, rows[0], 200, 'Intento eliminado');
});

router.get('/login-security/lockouts', authorizePermission('login_attempts.view'), async (req, res) => {
  const filters = loginLockoutsFilterSchema.parse(req.query);
  const clauses = [];
  const params = [];

  addFilter(filters, clauses, params, 'scope = ?', filters.scope);
  addFilter(filters, clauses, params, 'email_normalized ILIKE ?', filters.email ? `%${filters.email.toLowerCase()}%` : '');
  addFilter(filters, clauses, params, 'host(ip_address) ILIKE ?', filters.ip ? `%${filters.ip}%` : '');
  if (filters.activeOnly === 'true') clauses.push('locked_until > NOW()');

  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const { rows } = await query(
    `SELECT id, scope, email_normalized AS "emailNormalized",
            host(ip_address) AS "ipAddress", locked_until AS "lockedUntil",
            GREATEST(0, CEIL(EXTRACT(EPOCH FROM (locked_until - NOW()))))::int AS "retryAfterSeconds",
            reason, created_at AS "createdAt", updated_at AS "updatedAt"
     FROM login_lockouts
     ${whereSql}
     ORDER BY locked_until DESC`,
    params
  );
  success(res, rows);
});

router.delete('/login-security/lockouts/:id', authorizePermission('login_attempts.update'), async (req, res) => {
  const { rows } = await query(
    'DELETE FROM login_lockouts WHERE id = $1 RETURNING id, scope, email_normalized AS "emailNormalized", host(ip_address) AS "ipAddress"',
    [req.params.id]
  );
  if (!rows[0]) throw new AppError('Bloqueo no encontrado', 404);
  success(res, rows[0], 200, 'Bloqueo restablecido');
});

// ── Rate limit de APIs ───────────────────────────────────────
router.get('/api-rate-limits/settings', authorizePermission('api_rate_limits.view'), async (_req, res) => {
  success(res, await getApiRateLimitSettings(null, true));
});

router.put('/api-rate-limits/settings', authorizePermission('api_rate_limits.update'), async (req, res) => {
  const data = apiRateLimitSettingsSchema.parse(req.body);
  success(res, await updateApiRateLimitSettings(data, req.user.id), 200, 'Configuración actualizada');
});

router.post('/api-rate-limits/settings/reset', authorizePermission('api_rate_limits.update'), async (req, res) => {
  success(res, await resetApiRateLimitSettings(req.user.id), 200, 'Configuración restablecida');
});

router.get('/api-rate-limits/events', authorizePermission('api_rate_limits.view'), async (req, res) => {
  const filters = apiRateLimitFilterSchema.parse(req.query);
  const clauses = [];
  const params = [];

  addFilter(filters, clauses, params, 'rule = ?', filters.rule);
  addFilter(filters, clauses, params, 'host(ip_address) ILIKE ?', filters.ip ? `%${filters.ip}%` : '');
  addFilter(filters, clauses, params, 'path ILIKE ?', filters.path ? `%${filters.path}%` : '');
  addFilter(filters, clauses, params, 'created_at >= ?::timestamptz', filters.dateFrom);
  addFilter(filters, clauses, params, 'created_at <= ?::timestamptz', filters.dateTo);

  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const countRes = await query(`SELECT COUNT(*)::int AS total FROM api_rate_limit_events ${whereSql}`, params);
  params.push(filters.limit, filters.offset);
  const rowsRes = await query(
    `${apiRateLimitEventSelectSql()}
     ${whereSql}
     ORDER BY created_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  success(res, { events: rowsRes.rows, total: countRes.rows[0]?.total || 0 });
});

router.get('/api-rate-limits/events/:id', authorizePermission('api_rate_limits.view'), async (req, res) => {
  const { rows } = await query(
    `${apiRateLimitEventSelectSql()} WHERE id = $1`,
    [req.params.id]
  );
  if (!rows[0]) throw new AppError('Evento de rate limit no encontrado', 404);
  success(res, rows[0]);
});

router.delete('/api-rate-limits/events/:id', authorizePermission('api_rate_limits.delete'), async (req, res) => {
  const { rows } = await query(
    'DELETE FROM api_rate_limit_events WHERE id = $1 RETURNING id',
    [req.params.id]
  );
  if (!rows[0]) throw new AppError('Evento de rate limit no encontrado', 404);
  success(res, rows[0], 200, 'Evento eliminado');
});

router.get('/api-rate-limits/blocks', authorizePermission('api_rate_limits.view'), async (req, res) => {
  const filters = apiRateLimitBlocksFilterSchema.parse(req.query);
  const clauses = [];
  const params = [];

  addFilter(filters, clauses, params, 'rule = ?', filters.rule);
  addFilter(filters, clauses, params, 'host(ip_address) ILIKE ?', filters.ip ? `%${filters.ip}%` : '');
  if (filters.activeOnly === 'true') clauses.push('blocked_until > NOW()');

  const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const { rows } = await query(
    `${apiRateLimitBlockSelectSql()}
     ${whereSql}
     ORDER BY blocked_until DESC`,
    params
  );
  success(res, rows);
});

router.post('/api-rate-limits/blocks', authorizePermission('api_rate_limits.create'), async (req, res) => {
  const data = apiRateLimitManualBlockSchema.parse(req.body);
  const block = await createOrUpdateApiRateLimitBlock({
    ipAddress: data.ipAddress,
    rule: data.rule,
    blockMinutes: data.blockMinutes,
    reason: data.reason,
    requestCount: null,
    limitValue: null,
    path: 'manual',
    method: 'MANUAL',
    userAgent: req.get?.('user-agent') || null,
    requestId: req.get?.('x-request-id') || null,
  });
  if (!block) throw new AppError('No se pudo crear el bloqueo', 500);
  success(res, block, 201, 'IP bloqueada');
});

router.delete('/api-rate-limits/blocks/:id', authorizePermission('api_rate_limits.update'), async (req, res) => {
  const { rows } = await query(
    'DELETE FROM api_rate_limit_blocks WHERE id = $1 RETURNING id, host(ip_address) AS "ipAddress", rule',
    [req.params.id]
  );
  if (!rows[0]) throw new AppError('Bloqueo no encontrado', 404);
  invalidateApiRateLimitBlockCache(rows[0].ipAddress, rows[0].rule);
  success(res, rows[0], 200, 'Bloqueo restablecido');
});

module.exports = router;
