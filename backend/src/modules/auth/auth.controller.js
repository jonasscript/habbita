const bcrypt   = require('bcryptjs');
const jwt      = require('jsonwebtoken');
const { z }    = require('zod');
const { query } = require('../../config/db');
const config   = require('../../config/config');
const AppError = require('../../utils/AppError');
const { success } = require('../../utils/response');
const { getUserSecurityProfile } = require('../../services/rbac.service');
const {
  assertLoginAllowed,
  normalizeLoginEmail,
  recordLoginFailure,
  recordLoginSuccess,
} = require('../../services/auth-attempts.service');
const {
  clearRefreshCookie,
  getRefreshCookie,
  setRefreshCookie,
} = require('../../utils/session-cookies');

const loginSchema = z.object({
  email:    z.string().email(),
  password: z.string().min(6),
});
const DUMMY_PASSWORD_HASH = '$2a$12$J9AfqQbeOL9nlhMOjAQ4YubjzY4MlXhahTWAH3vAuZTaHAmHQCrAu';

const changePasswordSchema = z.object({
  currentPassword: z.string().min(6),
  newPassword:     z.string().min(8),
});

const issueSession = async (userId) => {
  const profile = await getUserSecurityProfile(userId);
  if (!profile) throw new AppError('Usuario no encontrado o inactivo', 401);

  const token = jwt.sign({ sub: userId, role: profile.role.code }, config.jwtSecret, {
    expiresIn: config.jwtExpiresIn,
  });
  const refreshToken = jwt.sign({ sub: userId, type: 'refresh' }, config.jwtSecret, {
    expiresIn: '30d',
  });

  return { token, refreshToken, user: profile };
};

// POST /auth/login
const login = async (req, res) => {
  const { email: rawEmail, password } = loginSchema.parse(req.body);
  const email = normalizeLoginEmail(rawEmail);
  await assertLoginAllowed('admin', email, req);

  const { rows } = await query(
    'SELECT id, email, password, is_active FROM users WHERE LOWER(email) = LOWER($1)',
    [email]
  );
  const user = rows[0];
  const valid = await bcrypt.compare(password, user?.password || DUMMY_PASSWORD_HASH);
  if (!user || !user.is_active || !valid) {
    await recordLoginFailure('admin', email, req, 'INVALID_CREDENTIALS');
    throw new AppError('Credenciales inválidas', 401);
  }

  await recordLoginSuccess('admin', email, req);
  const session = await issueSession(user.id);
  setRefreshCookie(req, res, 'admin', session.refreshToken);
  success(res, { token: session.token, user: session.user });
};

// GET /auth/me
const me = async (req, res) => {
  const { rows } = await query(
    `SELECT u.id, u.email,
            e.first_name, e.last_name, e.photo_url
     FROM users u
     LEFT JOIN employees e ON e.user_id = u.id
     WHERE u.id = $1`,
    [req.user.id]
  );
  const profile = await getUserSecurityProfile(req.user.id);
  success(res, { ...rows[0], ...profile });
};

// POST /auth/refresh
// Valida el refreshToken de la cookie y emite un nuevo access token + refresh token
const refresh = async (req, res) => {
  const refreshToken = getRefreshCookie(req, 'admin');
  if (!refreshToken) throw new AppError('Refresh token requerido', 401);

  let payload;
  try {
    payload = jwt.verify(refreshToken, config.jwtSecret);
  } catch {
    throw new AppError('Refresh token inválido o expirado', 401);
  }

  if (payload.type !== 'refresh') throw new AppError('Token incorrecto', 401);

  const { rows } = await query(
    'SELECT id, email, is_active FROM users WHERE id = $1',
    [payload.sub]
  );
  const user = rows[0];
  if (!user || !user.is_active) throw new AppError('Usuario inactivo', 401);

  const session = await issueSession(user.id);
  setRefreshCookie(req, res, 'admin', session.refreshToken);

  success(res, { token: session.token, user: session.user });
};

// POST /auth/logout
const logout = async (req, res) => {
  clearRefreshCookie(req, res, 'admin');
  success(res, null, 200, 'Sesión cerrada');
};

// PATCH /auth/change-password
const changePassword = async (req, res) => {
  const { currentPassword, newPassword } = changePasswordSchema.parse(req.body);

  const { rows } = await query('SELECT password FROM users WHERE id = $1', [req.user.id]);
  const valid = await bcrypt.compare(currentPassword, rows[0].password);
  if (!valid) throw new AppError('Contraseña actual incorrecta', 400);

  const hashed = await bcrypt.hash(newPassword, 12);
  await query(
    'UPDATE users SET password = $1, updated_by = $2 WHERE id = $3',
    [hashed, req.user.id, req.user.id]
  );

  success(res, null, 200, 'Contraseña actualizada');
};

module.exports = {
  login,
  me,
  refresh,
  logout,
  changePassword,
};
