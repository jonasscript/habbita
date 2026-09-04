const AppError = require('./AppError');
const config = require('../config/config');

const REFRESH_COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const REFRESH_COOKIE_NAMES = {
  admin: 'habbita_admin_refresh',
  owner: 'habbita_owner_refresh',
};

function authCookiePath(req, scope) {
  const base = req.baseUrl || '';
  if (scope === 'owner') return base ? `${base}/auth` : '/owner/auth';
  return base || '/auth';
}

function refreshCookieOptions(req, scope) {
  return {
    httpOnly: true,
    secure: config.nodeEnv === 'production',
    sameSite: 'lax',
    path: authCookiePath(req, scope),
    maxAge: REFRESH_COOKIE_MAX_AGE_MS,
  };
}

function setRefreshCookie(req, res, scope, refreshToken) {
  res.cookie(REFRESH_COOKIE_NAMES[scope], refreshToken, refreshCookieOptions(req, scope));
}

function clearRefreshCookie(req, res, scope) {
  const { maxAge, ...options } = refreshCookieOptions(req, scope);
  res.clearCookie(REFRESH_COOKIE_NAMES[scope], options);
}

function getRefreshCookie(req, scope) {
  return req.cookies?.[REFRESH_COOKIE_NAMES[scope]] || null;
}

function requestOrigin(req) {
  const origin = req.get('origin');
  if (origin) return origin;

  const referer = req.get('referer');
  if (!referer) return null;
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

function validateSessionOrigin(req, _res, next) {
  const origin = requestOrigin(req);
  if (!origin || config.frontendOrigins.includes(origin)) return next();
  return next(new AppError('Origen no permitido', 403));
}

module.exports = {
  clearRefreshCookie,
  getRefreshCookie,
  setRefreshCookie,
  validateSessionOrigin,
};
