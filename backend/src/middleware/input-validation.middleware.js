const AppError = require('../utils/AppError');
const config = require('../config/config');

const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);
const BODYLESS_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const defaultLimits = {
  maxPathLength: 2048,
  maxSegmentLength: 255,
  maxQueryKeys: 80,
  maxBodyKeys: 400,
  maxKeyLength: 80,
  maxQueryValueLength: 1000,
  maxBodyValueLength: 12000,
  maxArrayLength: 1000,
  maxDepth: 8,
};

const limits = { ...defaultLimits, ...(config.inputValidation || {}) };

function hasBody(req) {
  const length = Number(req.headers['content-length'] || 0);
  return length > 0 || Boolean(req.headers['transfer-encoding']);
}

function fail(message, statusCode = 400, code = 'INVALID_INPUT') {
  throw new AppError(message, statusCode, code);
}

function containsDisallowedControlChars(value, allowMultiline = false) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0) return true;
    if (code < 32) {
      if (allowMultiline && (code === 9 || code === 10 || code === 13)) continue;
      return true;
    }
    if (code >= 127 && code <= 159) return true;
  }
  return false;
}

function validateKey(key, path) {
  const name = String(key);
  if (!name || name.length > limits.maxKeyLength) {
    fail(`Campo inválido en ${path}.`);
  }
  if (UNSAFE_KEYS.has(name)) {
    fail('La solicitud contiene campos no permitidos.');
  }
  if (containsDisallowedControlChars(name)) {
    fail(`Campo inválido en ${path}.`);
  }
}

function validateValue(value, context) {
  const {
    path,
    depth = 0,
    source = 'body',
    allowMultiline = source === 'body',
    seen = new WeakSet(),
  } = context;

  if (depth > limits.maxDepth) fail('La solicitud excede la profundidad permitida.');
  if (value === null || value === undefined) return;

  if (typeof value === 'string') {
    const max = source === 'query' ? limits.maxQueryValueLength : limits.maxBodyValueLength;
    if (value.length > max) fail(`Valor demasiado largo en ${path}.`);
    if (containsDisallowedControlChars(value, allowMultiline)) fail(`Valor inválido en ${path}.`);
    return;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(`Número inválido en ${path}.`);
    return;
  }

  if (typeof value === 'boolean') return;

  if (Array.isArray(value)) {
    if (value.length > limits.maxArrayLength) fail(`Lista demasiado grande en ${path}.`);
    value.forEach((item, index) => validateValue(item, {
      path: `${path}.${index}`,
      depth: depth + 1,
      source,
      allowMultiline,
      seen,
    }));
    return;
  }

  if (typeof value === 'object') {
    if (seen.has(value)) fail('La solicitud contiene una estructura inválida.');
    seen.add(value);
    const keys = Object.keys(value);
    const maxKeys = source === 'query' ? limits.maxQueryKeys : limits.maxBodyKeys;
    if (keys.length > maxKeys) fail(`Demasiados campos en ${path}.`);
    keys.forEach((key) => {
      validateKey(key, path);
      validateValue(value[key], {
        path: path ? `${path}.${key}` : key,
        depth: depth + 1,
        source,
        allowMultiline,
        seen,
      });
    });
    return;
  }

  fail(`Tipo de dato inválido en ${path}.`);
}

function validateRequestEnvelope(req, _res, next) {
  try {
    const rawUrl = req.originalUrl || req.url || '';
    if (rawUrl.length > limits.maxPathLength) fail('URL demasiado larga.', 414, 'URL_TOO_LONG');
    if (containsDisallowedControlChars(rawUrl)) fail('URL inválida.');

    const segments = String(req.path || '').split('/');
    for (const segment of segments) {
      if (segment.length > limits.maxSegmentLength) fail('Segmento de URL demasiado largo.');
    }

    const contentType = req.headers['content-type'];
    if (BODYLESS_METHODS.has(req.method) && hasBody(req)) {
      fail('Este método no acepta cuerpo de solicitud.');
    }

    if (BODY_METHODS.has(req.method) && hasBody(req) && !contentType) {
      fail('Tipo de contenido requerido.', 415, 'UNSUPPORTED_MEDIA_TYPE');
    }

    if (BODY_METHODS.has(req.method) && hasBody(req) && contentType) {
      const allowed = req.is('application/json') ||
        req.is('application/x-www-form-urlencoded') ||
        req.is('multipart/form-data');
      if (!allowed) fail('Tipo de contenido no soportado.', 415, 'UNSUPPORTED_MEDIA_TYPE');
    }

    next();
  } catch (err) {
    next(err);
  }
}

function validateParsedInput(req, _res, next) {
  try {
    validateValue(req.query || {}, { path: 'query', source: 'query', allowMultiline: false });
    if (req.body && Object.keys(req.body).length) {
      validateValue(req.body, { path: 'body', source: 'body', allowMultiline: true });
    }
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = {
  validateParsedInput,
  validateRequestEnvelope,
};
