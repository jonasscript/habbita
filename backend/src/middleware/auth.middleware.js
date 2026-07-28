const jwt      = require('jsonwebtoken');
const config   = require('../config/config');
const AppError = require('../utils/AppError');
const {
  LEGACY_ROLE_MAP,
  getUserWithRole,
  hasPermission,
  isSystemAdminCode,
} = require('../services/rbac.service');

const authenticate = async (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return next(new AppError('No autenticado', 401));
  }

  const token = header.split(' ')[1];
  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret);
  } catch {
    return next(new AppError('Token inválido o expirado', 401));
  }

  const user = await getUserWithRole(payload.sub);
  if (!user || !user.is_active) {
    return next(new AppError('Usuario no encontrado o inactivo', 401));
  }

  req.user = {
    id: user.id,
    email: user.email,
    role_id: user.role_id,
    role_code: user.role_code,
    role_name: user.role_name,
    role: user.role_code,
    legacy_role: user.legacy_role,
    is_active: user.is_active,
    is_system_admin: isSystemAdminCode(user.role_code),
  };
  next();
};

const authorize = (...roles) =>
  (req, _res, next) => {
    const allowedCodes = roles.map(role => LEGACY_ROLE_MAP[role] || role);
    if (!req.user?.is_system_admin && !allowedCodes.includes(req.user.role_code)) {
      return next(new AppError('No tienes permisos para esta acción', 403));
    }
    next();
  };

const authorizeAdmin = () =>
  (req, _res, next) => {
    if (!req.user?.is_system_admin) {
      return next(new AppError('No tienes permisos para esta acción', 403));
    }
    next();
  };

const authorizePermission = (permissionKey) =>
  async (req, _res, next) => {
    if (await hasPermission(req.user, permissionKey)) return next();
    return next(new AppError('No tienes permisos para esta acción', 403));
  };

const authorizeAnyPermission = (...permissionKeys) =>
  async (req, _res, next) => {
    for (const permissionKey of permissionKeys) {
      if (await hasPermission(req.user, permissionKey)) return next();
    }
    return next(new AppError('No tienes permisos para esta acción', 403));
  };

module.exports = {
  authenticate,
  authorize,
  authorizeAdmin,
  authorizePermission,
  authorizeAnyPermission,
};
