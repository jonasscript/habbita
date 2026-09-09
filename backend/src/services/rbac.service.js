const { query } = require('../config/db');

const SYSTEM_ROLE_CODES = {
  ADMIN: 'ADMIN',
  ADMINISTRADOR: 'ADMINISTRADOR',
  SUPERVISOR: 'SUPERVISOR',
  EMPLEADO: 'EMPLEADO',
  PROPIETARIO: 'PROPIETARIO',
};

const LEGACY_ROLE_MAP = {
  ADMIN: SYSTEM_ROLE_CODES.ADMIN,
  HR: SYSTEM_ROLE_CODES.ADMINISTRADOR,
  ADMINISTRADOR: SYSTEM_ROLE_CODES.ADMINISTRADOR,
  SUPERVISOR: SYSTEM_ROLE_CODES.SUPERVISOR,
  EMPLEADO: SYSTEM_ROLE_CODES.EMPLEADO,
  PROPIETARIO: SYSTEM_ROLE_CODES.PROPIETARIO,
};

const USER_ROLE_CACHE_TTL_MS = 5_000;
const PERMISSION_CHECK_CACHE_TTL_MS = 5_000;
const userRoleCache = new Map();
const permissionCheckCache = new Map();

function invalidateRbacCache(userId = null) {
  if (!userId) {
    userRoleCache.clear();
    permissionCheckCache.clear();
    return;
  }
  userRoleCache.delete(String(userId));
}

const isSystemAdminCode = (code) => code === SYSTEM_ROLE_CODES.ADMIN;

function roleToApi(row) {
  if (!row) return null;
  return {
    id: row.role_id || row.id,
    code: row.role_code || row.code,
    name: row.role_name || row.name,
    description: row.role_description || row.description || null,
    isSystem: row.role_is_system ?? row.is_system ?? false,
  };
}

function buildMenuTree(items) {
  const map = new Map();
  const roots = [];

  for (const item of items) {
    map.set(item.id, { ...item, children: [] });
  }

  for (const item of items) {
    const node = map.get(item.id);
    if (item.parent_id && map.has(item.parent_id)) {
      map.get(item.parent_id).children.push(node);
    } else {
      roots.push(node);
    }
  }

  return roots;
}

async function getRoleByCode(code) {
  const { rows } = await query(
    `SELECT id, code, name, description, is_system, is_active
     FROM roles
     WHERE code = $1`,
    [code]
  );
  return rows[0] || null;
}

async function getUserWithRole(userId) {
  const cacheKey = String(userId || '');
  const cached = userRoleCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const { rows } = await query(
    `SELECT u.id, u.email, u.is_active,
            r.id AS role_id, r.code AS role_code, r.name AS role_name,
            r.description AS role_description, r.is_system AS role_is_system
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1`,
    [userId]
  );
  const user = rows[0] || null;
  if (cacheKey) {
    userRoleCache.set(cacheKey, {
      value: user,
      expiresAt: Date.now() + USER_ROLE_CACHE_TTL_MS,
    });
  }
  return user;
}

async function getPermissionsForRole(roleId, roleCode) {
  if (isSystemAdminCode(roleCode)) {
    const { rows } = await query(
      `SELECT p.key
       FROM permissions p
       WHERE p.is_active = TRUE
       ORDER BY p.key`
    );
    return rows.map(row => row.key);
  }

  const { rows } = await query(
    `SELECT DISTINCT p.key
     FROM role_permissions rp
     JOIN permissions p ON p.id = rp.permission_id
     WHERE rp.role_id = $1 AND p.is_active = TRUE
     ORDER BY p.key`,
    [roleId]
  );
  return rows.map(row => row.key);
}

async function hasPermission(user, permissionKey) {
  if (!user || !permissionKey) return false;
  if (isSystemAdminCode(user.role_code || user.role?.code)) return true;
  const roleId = user.role_id || user.role?.id;
  if (!roleId) return false;

  const cacheKey = `${roleId}:${permissionKey}`;
  const cached = permissionCheckCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const { rows } = await query(
    `SELECT 1
     FROM role_permissions rp
     JOIN permissions p ON p.id = rp.permission_id
     WHERE rp.role_id = $1 AND p.key = $2 AND p.is_active = TRUE
     LIMIT 1`,
    [roleId, permissionKey]
  );
  const allowed = !!rows[0];
  permissionCheckCache.set(cacheKey, {
    value: allowed,
    expiresAt: Date.now() + PERMISSION_CHECK_CACHE_TTL_MS,
  });
  return allowed;
}

async function getMenuForRole(roleId, roleCode) {
  const params = [];
  let joinSql = '';
  let whereSql = 'mo.is_active = TRUE';

  if (!isSystemAdminCode(roleCode)) {
    params.push(roleId);
    joinSql = 'JOIN role_menu_options rmo ON rmo.menu_option_id = mo.id';
    whereSql += ' AND rmo.role_id = $1';
  }

  const { rows } = await query(
    `SELECT DISTINCT mo.id, mo.name, mo.label, mo.path, mo.icon, mo.parent_id,
            mo.sort_order, mo.is_active, mo.is_navigation
     FROM menu_options mo
     ${joinSql}
     WHERE ${whereSql}
     ORDER BY mo.sort_order ASC, mo.label ASC`,
    params
  );

  return buildMenuTree(rows);
}

async function getUserSecurityProfile(userId) {
  const user = await getUserWithRole(userId);
  if (!user || !user.is_active) return null;

  const role = roleToApi(user);
  const permissions = await getPermissionsForRole(role.id, role.code);
  const menu = await getMenuForRole(role.id, role.code);

  return {
    id: user.id,
    email: user.email,
    role,
    roleId: role.id,
    roleCode: role.code,
    roleName: role.name,
    isSystemAdmin: isSystemAdminCode(role.code),
    permissions,
    menu,
  };
}

module.exports = {
  SYSTEM_ROLE_CODES,
  LEGACY_ROLE_MAP,
  buildMenuTree,
  getRoleByCode,
  getUserWithRole,
  getUserSecurityProfile,
  getPermissionsForRole,
  invalidateRbacCache,
  getMenuForRole,
  hasPermission,
  isSystemAdminCode,
};
