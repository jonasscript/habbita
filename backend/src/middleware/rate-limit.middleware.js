const AppError = require('../utils/AppError');
const {
  apiRateLimitIp,
  cleanupOldApiRateLimitData,
  findActiveApiRateLimitBlock,
  getApiRateLimitSettings,
  recordApiRateLimitBlockedRequest,
} = require('../services/api-rate-limit.service');

const stores = new Map();
let lastCleanupAt = 0;

function clientIp(req) {
  return apiRateLimitIp(req);
}

function isHealthRequest(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const path = String(req.path || '').replace(/\/+$/, '') || '/';
  return path === '/' ||
    path === '/health' ||
    path === '/api/v1' ||
    path === '/nubbik' ||
    path === '/nubbik/health' ||
    path === '/nubbik/api/v1' ||
    path === '/nubbik/api/v1/health' ||
    path === '/porton_del_rio_api' ||
    path === '/porton_del_rio_api/health' ||
    path === '/porton_del_rio_api/api/v1' ||
    path === '/porton_del_rio_api/api/v1/health';
}

function isAuthPath(path) {
  return /\/(?:owner\/)?auth\/(?:login|refresh|logout)$/.test(path);
}

function isUploadOrOcrPath(path, method) {
  if (!['POST', 'PUT', 'PATCH'].includes(method)) return false;
  return /\/ocr\/scan$/.test(path) ||
    /\/movements\/scan$/.test(path) ||
    /\/movements\/import-excel$/.test(path) ||
    /\/payments\/[^/]+\/proof$/.test(path) ||
    /\/payments\/[^/]+\/ocr-confirm$/.test(path) ||
    /\/owners\/[^/]+\/mora\/payments$/.test(path) ||
    /\/owners\/import$/.test(path) ||
    /\/imports\/aprovic-bootstrap$/.test(path) ||
    /\/admin-expenses$/.test(path) ||
    /\/config\/logo$/.test(path) ||
    /\/announcements$/.test(path);
}

function isSensitivePath(path, method) {
  if (isAuthPath(path)) return true;
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return false;
  return /\/users(?:\/|$)/.test(path) ||
    /\/roles(?:\/|$)/.test(path) ||
    /\/permissions(?:\/|$)/.test(path) ||
    /\/menu-options(?:\/|$)/.test(path) ||
    /\/login-security(?:\/|$)/.test(path) ||
    /\/payroll(?:\/|$)/.test(path) ||
    /\/payment-requests(?:\/|$)/.test(path);
}

function cleanupExpiredBuckets(now) {
  if (now - lastCleanupAt < 60 * 1000) return;
  lastCleanupAt = now;

  for (const [storeName, store] of stores.entries()) {
    for (const [key, bucket] of store.entries()) {
      if (bucket.resetAt <= now) store.delete(key);
    }
    if (store.size === 0) stores.delete(storeName);
  }
}

function getStore(name) {
  if (!stores.has(name)) stores.set(name, new Map());
  return stores.get(name);
}

function checkBucket(rule, key, now) {
  const store = getStore(rule.name);
  let bucket = store.get(key);

  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + rule.windowMs };
    store.set(key, bucket);
  }

  bucket.count += 1;
  const remaining = Math.max(0, rule.max - bucket.count);
  const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));

  return {
    allowed: bucket.count <= rule.max,
    count: bucket.count,
    limit: rule.max,
    remaining,
    resetAt: bucket.resetAt,
    retryAfter,
    ruleName: rule.name,
    windowMs: rule.windowMs,
  };
}

function responseHeaders(result, includeRetryAfter = false) {
  return {
    ...(includeRetryAfter ? { 'Retry-After': result.retryAfter } : {}),
    'RateLimit-Limit': result.limit,
    'RateLimit-Remaining': result.remaining,
    'RateLimit-Reset': result.retryAfter,
    'X-RateLimit-Limit': result.limit,
    'X-RateLimit-Remaining': result.remaining,
    'X-RateLimit-Reset': Math.ceil(result.resetAt / 1000),
  };
}

function createApiRateLimiter(config) {
  return async (req, res, next) => {
    let rateLimit;
    try {
      rateLimit = await getApiRateLimitSettings(config);
      if (!rateLimit.enabled || req.method === 'OPTIONS' || isHealthRequest(req)) return next();
    } catch (err) {
      return next(err);
    }

    const now = Date.now();
    const windowMs = rateLimit.windowMinutes * 60 * 1000;
    const rules = {
      general: { name: 'general', max: rateLimit.generalMax, windowMs },
      auth: { name: 'auth', max: rateLimit.authMax, windowMs },
      sensitive: { name: 'sensitive', max: rateLimit.sensitiveMax, windowMs },
      upload: { name: 'upload', max: rateLimit.uploadMax, windowMs },
    };
    const path = String(req.path || '').toLowerCase();
    const ip = clientIp(req);
    const applicable = [rules.general];

    if (isUploadOrOcrPath(path, req.method)) {
      applicable.push(rules.upload);
    } else if (isAuthPath(path)) {
      applicable.push(rules.auth);
    } else if (isSensitivePath(path, req.method)) {
      applicable.push(rules.sensitive);
    }

    try {
      await cleanupOldApiRateLimitData(rateLimit);
      const persistedRules = [{ name: 'manual', max: 1 }, ...applicable];
      for (const rule of persistedRules) {
        const block = await findActiveApiRateLimitBlock(ip, rule.name);
        if (!block) continue;

        const result = {
          limit: block.limitValue || rule.max,
          remaining: 0,
          resetAt: Date.now() + Number(block.retryAfterSeconds || 1) * 1000,
          retryAfter: block.retryAfterSeconds || 1,
          ruleName: rule.name,
        };
        return next(new AppError(
          'Demasiadas solicitudes. Intenta nuevamente en unos minutos.',
          429,
          'API_RATE_LIMITED',
          { headers: responseHeaders(result, true) }
        ));
      }
    } catch (err) {
      return next(err);
    }

    cleanupExpiredBuckets(now);

    const results = applicable.map(rule => checkBucket(rule, `${rule.name}:${ip}`, now));
    const blocked = results.find(result => !result.allowed);
    const headerResult = blocked || results.reduce((current, result) =>
      result.remaining < current.remaining ? result : current
    );

    for (const [name, value] of Object.entries(responseHeaders(headerResult))) {
      res.setHeader(name, String(value));
    }

    if (!blocked) return next();

    try {
      await recordApiRateLimitBlockedRequest(req, blocked, rateLimit);
    } catch (err) {
      console.warn('[api-rate-limit] No se pudo registrar bloqueo:', err.message);
    }

    return next(new AppError(
      'Demasiadas solicitudes. Intenta nuevamente en unos minutos.',
      429,
      'API_RATE_LIMITED',
      { headers: responseHeaders(blocked, true) }
    ));
  };
}

module.exports = {
  createApiRateLimiter,
};
