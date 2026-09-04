const { query } = require('../config/db');
const AppError = require('../utils/AppError');
const { newId } = require('../utils/id');

const DEFAULT_SETTINGS = {
  maxFailedAttempts: 5,
  windowMinutes: 15,
  lockoutMinutes: 15,
  retentionDays: 30,
};
const LOCKOUT_MESSAGE = 'Demasiados intentos. Intenta nuevamente en unos minutos.';

let lastCleanupAt = 0;

function normalizeLoginEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function loginIp(req) {
  const raw = String(req.ip || req.socket?.remoteAddress || '0.0.0.0').trim();
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

function loginUserAgent(req) {
  const value = req.get?.('user-agent') || req.headers?.['user-agent'] || '';
  return String(value).slice(0, 1000);
}

function loginRequestId(req) {
  const value = req.get?.('x-request-id') || req.get?.('x-correlation-id') ||
    req.headers?.['x-request-id'] || req.headers?.['x-correlation-id'] || '';
  return String(value).slice(0, 80) || null;
}

function loginContext(scope, email, req) {
  return {
    scope,
    email: normalizeLoginEmail(email),
    ip: loginIp(req),
    userAgent: loginUserAgent(req),
    requestId: loginRequestId(req),
  };
}

async function cleanupOldLoginAttemptData() {
  const now = Date.now();
  if (now - lastCleanupAt < 60 * 60 * 1000) return;
  lastCleanupAt = now;
  const settings = await getLoginSecuritySettings();

  try {
    await query(
      `DELETE FROM login_attempts
       WHERE created_at < NOW() - ($1::int * INTERVAL '1 day')`,
      [settings.retentionDays]
    );
    await query(
      `DELETE FROM login_lockouts
       WHERE locked_until < NOW() - ($1::int * INTERVAL '1 day')`,
      [settings.retentionDays]
    );
  } catch (err) {
    console.warn('[auth-attempts] No se pudo limpiar auditoria antigua:', err.message);
  }
}

function settingsFromRow(row) {
  if (!row) return DEFAULT_SETTINGS;
  return {
    maxFailedAttempts: Number(row.max_failed_attempts ?? row.maxFailedAttempts ?? DEFAULT_SETTINGS.maxFailedAttempts),
    windowMinutes: Number(row.window_minutes ?? row.windowMinutes ?? DEFAULT_SETTINGS.windowMinutes),
    lockoutMinutes: Number(row.lockout_minutes ?? row.lockoutMinutes ?? DEFAULT_SETTINGS.lockoutMinutes),
    retentionDays: Number(row.retention_days ?? row.retentionDays ?? DEFAULT_SETTINGS.retentionDays),
    updatedBy: row.updated_by ?? row.updatedBy ?? null,
    updatedAt: row.updated_at ?? row.updatedAt ?? null,
  };
}

async function getLoginSecuritySettings() {
  try {
    const { rows } = await query(
      `INSERT INTO login_security_settings (id)
       VALUES ('default')
       ON CONFLICT (id) DO NOTHING
       RETURNING max_failed_attempts, window_minutes, lockout_minutes, retention_days, updated_by, updated_at`
    );
    if (rows[0]) return settingsFromRow(rows[0]);

    const settings = await query(
      `SELECT max_failed_attempts, window_minutes, lockout_minutes, retention_days, updated_by, updated_at
       FROM login_security_settings
       WHERE id = 'default'`
    );
    return settingsFromRow(settings.rows[0]);
  } catch (err) {
    if (err.code === '42P01') return DEFAULT_SETTINGS;
    throw err;
  }
}

async function updateLoginSecuritySettings(data, updatedBy) {
  const { rows } = await query(
    `INSERT INTO login_security_settings
       (id, max_failed_attempts, window_minutes, lockout_minutes, retention_days, updated_by)
     VALUES ('default', $1, $2, $3, $4, $5)
     ON CONFLICT (id)
     DO UPDATE SET max_failed_attempts = EXCLUDED.max_failed_attempts,
                   window_minutes = EXCLUDED.window_minutes,
                   lockout_minutes = EXCLUDED.lockout_minutes,
                   retention_days = EXCLUDED.retention_days,
                   updated_by = EXCLUDED.updated_by
     RETURNING max_failed_attempts, window_minutes, lockout_minutes, retention_days, updated_by, updated_at`,
    [data.maxFailedAttempts, data.windowMinutes, data.lockoutMinutes, data.retentionDays, updatedBy || null]
  );
  return settingsFromRow(rows[0]);
}

async function resetLoginSecuritySettings(updatedBy) {
  return updateLoginSecuritySettings(DEFAULT_SETTINGS, updatedBy);
}

async function assertLoginAllowed(scope, email, req) {
  await cleanupOldLoginAttemptData();
  const ctx = loginContext(scope, email, req);
  const { rows } = await query(
    `SELECT locked_until,
            GREATEST(1, CEIL(EXTRACT(EPOCH FROM (locked_until - NOW()))))::int AS retry_after
     FROM login_lockouts
     WHERE scope = $1
       AND email_normalized = $2
       AND ip_address = $3::inet
       AND locked_until > NOW()
     LIMIT 1`,
    [ctx.scope, ctx.email, ctx.ip]
  );

  if (!rows[0]) return;
  throw new AppError(LOCKOUT_MESSAGE, 429, 'LOGIN_RATE_LIMITED', {
    headers: { 'Retry-After': rows[0].retry_after },
  });
}

async function recordLoginAttempt(ctx, success, reason) {
  await query(
    `INSERT INTO login_attempts
       (id, scope, email_normalized, ip_address, user_agent, success, reason, request_id)
     VALUES ($1, $2, $3, $4::inet, $5, $6, $7, $8)`,
    [newId(), ctx.scope, ctx.email, ctx.ip, ctx.userAgent, success, reason, ctx.requestId]
  );
}

async function recentFailedAttemptCount(ctx) {
  const settings = await getLoginSecuritySettings();
  const { rows } = await query(
    `WITH last_success AS (
       SELECT MAX(created_at) AS at
       FROM login_attempts
       WHERE scope = $1
         AND email_normalized = $2
         AND ip_address = $3::inet
         AND success = TRUE
     )
     SELECT COUNT(*)::int AS failed_count
     FROM login_attempts la
     CROSS JOIN last_success ls
     WHERE la.scope = $1
       AND la.email_normalized = $2
       AND la.ip_address = $3::inet
       AND la.success = FALSE
       AND la.created_at >= NOW() - ($4::int * INTERVAL '1 minute')
       AND la.created_at > COALESCE(ls.at, '-infinity'::timestamptz)`,
    [ctx.scope, ctx.email, ctx.ip, settings.windowMinutes]
  );
  return Number(rows[0]?.failed_count || 0);
}

async function createLoginLockout(ctx, reason) {
  const settings = await getLoginSecuritySettings();
  await query(
    `INSERT INTO login_lockouts
       (id, scope, email_normalized, ip_address, locked_until, reason)
     VALUES ($1, $2, $3, $4::inet, NOW() + ($5::int * INTERVAL '1 minute'), $6)
     ON CONFLICT (scope, email_normalized, ip_address)
     DO UPDATE SET locked_until = EXCLUDED.locked_until,
                   reason = EXCLUDED.reason`,
    [newId(), ctx.scope, ctx.email, ctx.ip, settings.lockoutMinutes, reason]
  );
}

async function recordLoginFailure(scope, email, req, reason = 'INVALID_CREDENTIALS') {
  const ctx = loginContext(scope, email, req);
  await recordLoginAttempt(ctx, false, reason);
  const failedCount = await recentFailedAttemptCount(ctx);
  const settings = await getLoginSecuritySettings();
  if (failedCount >= settings.maxFailedAttempts) {
    await createLoginLockout(ctx, reason);
  }
}

async function clearLoginFailures(scope, email, req) {
  const ctx = loginContext(scope, email, req);
  await query(
    `DELETE FROM login_lockouts
     WHERE scope = $1
       AND email_normalized = $2
       AND ip_address = $3::inet`,
    [ctx.scope, ctx.email, ctx.ip]
  );
}

async function recordLoginSuccess(scope, email, req) {
  const ctx = loginContext(scope, email, req);
  await recordLoginAttempt(ctx, true, 'SUCCESS');
  await clearLoginFailures(scope, email, req);
}

module.exports = {
  assertLoginAllowed,
  clearLoginFailures,
  getLoginSecuritySettings,
  normalizeLoginEmail,
  recordLoginFailure,
  recordLoginSuccess,
  resetLoginSecuritySettings,
  updateLoginSecuritySettings,
};
