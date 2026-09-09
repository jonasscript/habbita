const { query } = require('../config/db');
const { newId } = require('../utils/id');

const DEFAULT_SETTINGS = {
  enabled: true,
  windowMinutes: 15,
  generalMax: 300,
  authMax: 60,
  sensitiveMax: 60,
  uploadMax: 20,
  blockMinutes: 15,
  retentionDays: 30,
};

let settingsCache = null;
let settingsCacheAt = 0;
let lastCleanupAt = 0;
const BLOCK_CACHE_TTL_MS = 5_000;
const activeBlockCache = new Map();

function isMissingTableError(err) {
  return err?.code === '42P01' || err?.code === '42703';
}

function apiRateLimitIp(req) {
  const raw = String(req.ip || req.socket?.remoteAddress || '0.0.0.0').trim();
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

function apiRateLimitUserAgent(req) {
  const value = req.get?.('user-agent') || req.headers?.['user-agent'] || '';
  return String(value).slice(0, 1000);
}

function apiRateLimitRequestId(req) {
  const value = req.get?.('x-request-id') || req.get?.('x-correlation-id') ||
    req.headers?.['x-request-id'] || req.headers?.['x-correlation-id'] || '';
  return String(value).slice(0, 80) || null;
}

function settingsFromRow(row, fallback = DEFAULT_SETTINGS) {
  if (!row) return { ...fallback };
  return {
    enabled: row.enabled ?? row.rateLimitEnabled ?? fallback.enabled,
    windowMinutes: Number(row.window_minutes ?? row.windowMinutes ?? fallback.windowMinutes),
    generalMax: Number(row.general_max ?? row.generalMax ?? fallback.generalMax),
    authMax: Number(row.auth_max ?? row.authMax ?? fallback.authMax),
    sensitiveMax: Number(row.sensitive_max ?? row.sensitiveMax ?? fallback.sensitiveMax),
    uploadMax: Number(row.upload_max ?? row.uploadMax ?? fallback.uploadMax),
    blockMinutes: Number(row.block_minutes ?? row.blockMinutes ?? fallback.blockMinutes),
    retentionDays: Number(row.retention_days ?? row.retentionDays ?? fallback.retentionDays),
    updatedBy: row.updated_by ?? row.updatedBy ?? null,
    updatedAt: row.updated_at ?? row.updatedAt ?? null,
  };
}

function settingsWithConfigDefaults(config) {
  const rateLimit = config?.rateLimit || {};
  return {
    enabled: rateLimit.enabled ?? DEFAULT_SETTINGS.enabled,
    windowMinutes: rateLimit.windowMinutes ?? DEFAULT_SETTINGS.windowMinutes,
    generalMax: rateLimit.generalMax ?? DEFAULT_SETTINGS.generalMax,
    authMax: rateLimit.authMax ?? DEFAULT_SETTINGS.authMax,
    sensitiveMax: rateLimit.sensitiveMax ?? DEFAULT_SETTINGS.sensitiveMax,
    uploadMax: rateLimit.uploadMax ?? DEFAULT_SETTINGS.uploadMax,
    blockMinutes: rateLimit.blockMinutes ?? DEFAULT_SETTINGS.blockMinutes,
    retentionDays: rateLimit.retentionDays ?? DEFAULT_SETTINGS.retentionDays,
  };
}

function blockCacheKey(ipAddress, rule) {
  return JSON.stringify([String(ipAddress), String(rule)]);
}

function invalidateApiRateLimitBlockCache(ipAddress = null, rule = null) {
  if (!ipAddress && !rule) {
    activeBlockCache.clear();
    return;
  }

  for (const key of activeBlockCache.keys()) {
    let cachedIp;
    let cachedRule;
    try {
      [cachedIp, cachedRule] = JSON.parse(key);
    } catch (_) {
      activeBlockCache.delete(key);
      continue;
    }
    if ((!ipAddress || cachedIp === String(ipAddress)) && (!rule || cachedRule === String(rule))) {
      activeBlockCache.delete(key);
    }
  }
}

function getCachedActiveBlock(ipAddress, rule) {
  const cached = activeBlockCache.get(blockCacheKey(ipAddress, rule));
  if (!cached || cached.expiresAt <= Date.now()) return undefined;
  return cached.value;
}

function setCachedActiveBlock(ipAddress, rule, value) {
  const ttl = value?.retryAfterSeconds
    ? Math.min(BLOCK_CACHE_TTL_MS, Number(value.retryAfterSeconds) * 1000)
    : BLOCK_CACHE_TTL_MS;
  activeBlockCache.set(blockCacheKey(ipAddress, rule), {
    value,
    expiresAt: Date.now() + Math.max(1000, ttl),
  });
}

async function cleanupOldApiRateLimitData(settings) {
  const now = Date.now();
  if (now - lastCleanupAt < 60 * 60 * 1000) return;
  lastCleanupAt = now;

  try {
    await query(
      `DELETE FROM api_rate_limit_events
       WHERE created_at < NOW() - ($1::int * INTERVAL '1 day')`,
      [settings.retentionDays]
    );
    await query(
      `DELETE FROM api_rate_limit_blocks
       WHERE blocked_until < NOW() - ($1::int * INTERVAL '1 day')`,
      [settings.retentionDays]
    );
  } catch (err) {
    if (!isMissingTableError(err)) {
      console.warn('[api-rate-limit] No se pudo limpiar auditoria antigua:', err.message);
    }
  }
}

async function getApiRateLimitSettings(config = null, force = false) {
  const now = Date.now();
  if (!force && settingsCache && now - settingsCacheAt < 30 * 1000) return settingsCache;

  const fallback = settingsWithConfigDefaults(config);
  try {
    const { rows } = await query(
      `INSERT INTO api_rate_limit_settings (id)
       VALUES ('default')
       ON CONFLICT (id) DO NOTHING
       RETURNING enabled, window_minutes, general_max, auth_max, sensitive_max, upload_max,
                 block_minutes, retention_days, updated_by, updated_at`
    );
    if (rows[0]) {
      settingsCache = settingsFromRow(rows[0], fallback);
      settingsCacheAt = now;
      return settingsCache;
    }

    const settings = await query(
      `SELECT enabled, window_minutes, general_max, auth_max, sensitive_max, upload_max,
              block_minutes, retention_days, updated_by, updated_at
       FROM api_rate_limit_settings
       WHERE id = 'default'`
    );
    settingsCache = settingsFromRow(settings.rows[0], fallback);
    settingsCacheAt = now;
    return settingsCache;
  } catch (err) {
    if (isMissingTableError(err)) return fallback;
    console.warn('[api-rate-limit] Usando configuración de entorno:', err.message);
    return fallback;
  }
}

async function updateApiRateLimitSettings(data, updatedBy) {
  const { rows } = await query(
    `INSERT INTO api_rate_limit_settings
       (id, enabled, window_minutes, general_max, auth_max, sensitive_max, upload_max,
        block_minutes, retention_days, updated_by)
     VALUES ('default', $1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (id)
     DO UPDATE SET enabled = EXCLUDED.enabled,
                   window_minutes = EXCLUDED.window_minutes,
                   general_max = EXCLUDED.general_max,
                   auth_max = EXCLUDED.auth_max,
                   sensitive_max = EXCLUDED.sensitive_max,
                   upload_max = EXCLUDED.upload_max,
                   block_minutes = EXCLUDED.block_minutes,
                   retention_days = EXCLUDED.retention_days,
                   updated_by = EXCLUDED.updated_by
     RETURNING enabled, window_minutes, general_max, auth_max, sensitive_max, upload_max,
               block_minutes, retention_days, updated_by, updated_at`,
    [
      data.enabled,
      data.windowMinutes,
      data.generalMax,
      data.authMax,
      data.sensitiveMax,
      data.uploadMax,
      data.blockMinutes,
      data.retentionDays,
      updatedBy || null,
    ]
  );
  settingsCache = settingsFromRow(rows[0]);
  settingsCacheAt = Date.now();
  return settingsCache;
}

async function resetApiRateLimitSettings(updatedBy) {
  return updateApiRateLimitSettings(DEFAULT_SETTINGS, updatedBy);
}

async function findActiveApiRateLimitBlock(ipAddress, rule) {
  const cached = getCachedActiveBlock(ipAddress, rule);
  if (cached !== undefined) return cached;

  try {
    const { rows } = await query(
      `SELECT id, host(ip_address) AS "ipAddress", rule, blocked_until AS "blockedUntil",
              reason, request_count AS "requestCount", limit_value AS "limitValue",
              path, method, user_agent AS "userAgent", request_id AS "requestId",
              created_at AS "createdAt", updated_at AS "updatedAt",
              GREATEST(1, CEIL(EXTRACT(EPOCH FROM (blocked_until - NOW()))))::int AS "retryAfterSeconds"
       FROM api_rate_limit_blocks
       WHERE ip_address = $1::inet
         AND rule = $2
         AND blocked_until > NOW()
       LIMIT 1`,
      [ipAddress, rule]
    );
    const block = rows[0] || null;
    setCachedActiveBlock(ipAddress, rule, block);
    return block;
  } catch (err) {
    if (isMissingTableError(err)) return null;
    console.warn('[api-rate-limit] No se pudo leer bloqueo activo:', err.message);
    return null;
  }
}

async function recordApiRateLimitEvent(data) {
  try {
    await query(
      `INSERT INTO api_rate_limit_events
         (id, ip_address, rule, method, path, request_count, limit_value,
          window_seconds, retry_after_seconds, user_agent, request_id, reason)
       VALUES ($1, $2::inet, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        newId(),
        data.ipAddress,
        data.rule,
        data.method,
        data.path,
        data.requestCount,
        data.limitValue,
        data.windowSeconds,
        data.retryAfterSeconds,
        data.userAgent || null,
        data.requestId || null,
        data.reason || 'RATE_LIMIT_EXCEEDED',
      ]
    );
  } catch (err) {
    if (!isMissingTableError(err)) {
      console.warn('[api-rate-limit] No se pudo registrar evento:', err.message);
    }
  }
}

async function createOrUpdateApiRateLimitBlock(data) {
  try {
    const { rows } = await query(
      `INSERT INTO api_rate_limit_blocks
         (id, ip_address, rule, blocked_until, reason, request_count, limit_value,
          path, method, user_agent, request_id)
       VALUES ($1, $2::inet, $3, NOW() + ($4::int * INTERVAL '1 minute'), $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (ip_address, rule)
       DO UPDATE SET blocked_until = EXCLUDED.blocked_until,
                     reason = EXCLUDED.reason,
                     request_count = EXCLUDED.request_count,
                     limit_value = EXCLUDED.limit_value,
                     path = EXCLUDED.path,
                     method = EXCLUDED.method,
                     user_agent = EXCLUDED.user_agent,
                     request_id = EXCLUDED.request_id
       RETURNING id, host(ip_address) AS "ipAddress", rule, blocked_until AS "blockedUntil",
                 reason, request_count AS "requestCount", limit_value AS "limitValue",
                 path, method, user_agent AS "userAgent", request_id AS "requestId",
                 created_at AS "createdAt", updated_at AS "updatedAt",
                 GREATEST(1, CEIL(EXTRACT(EPOCH FROM (blocked_until - NOW()))))::int AS "retryAfterSeconds"`,
      [
        newId(),
        data.ipAddress,
        data.rule,
        data.blockMinutes,
        data.reason || 'RATE_LIMIT_EXCEEDED',
        data.requestCount || null,
        data.limitValue || null,
        data.path || null,
        data.method || null,
        data.userAgent || null,
        data.requestId || null,
      ]
    );
    const block = rows[0] || null;
    if (block) setCachedActiveBlock(data.ipAddress, data.rule, block);
    return block;
  } catch (err) {
    if (isMissingTableError(err)) return null;
    console.warn('[api-rate-limit] No se pudo persistir bloqueo:', err.message);
    return null;
  }
}

async function recordApiRateLimitBlockedRequest(req, result, settings) {
  const ipAddress = apiRateLimitIp(req);
  const payload = {
    ipAddress,
    rule: result.ruleName,
    method: req.method,
    path: String(req.originalUrl || req.url || req.path || '').slice(0, 500),
    requestCount: result.count,
    limitValue: result.limit,
    windowSeconds: Math.round(result.windowMs / 1000),
    retryAfterSeconds: result.retryAfter,
    userAgent: apiRateLimitUserAgent(req),
    requestId: apiRateLimitRequestId(req),
    reason: 'RATE_LIMIT_EXCEEDED',
  };

  await recordApiRateLimitEvent(payload);
  return createOrUpdateApiRateLimitBlock({
    ...payload,
    blockMinutes: settings.blockMinutes,
  });
}

module.exports = {
  DEFAULT_SETTINGS,
  apiRateLimitIp,
  createOrUpdateApiRateLimitBlock,
  findActiveApiRateLimitBlock,
  getApiRateLimitSettings,
  invalidateApiRateLimitBlockCache,
  recordApiRateLimitBlockedRequest,
  resetApiRateLimitSettings,
  updateApiRateLimitSettings,
  cleanupOldApiRateLimitData,
};
