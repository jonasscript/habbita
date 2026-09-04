const crypto = require('crypto');
const config = require('../config/config');

const GENERIC_SERVER_MESSAGE = 'Error interno del servidor';
const GENERIC_OPERATION_MESSAGE = 'No se pudo completar la operación. Intenta nuevamente.';
const TEMPORARY_UNAVAILABLE_MESSAGE = 'Servicio temporalmente no disponible. Intenta nuevamente.';

const safeStatusCode = (statusCode) => {
  const parsed = Number(statusCode);
  return Number.isInteger(parsed) && parsed >= 400 && parsed <= 599 ? parsed : 500;
};

const getRequestId = (req) => {
  const incomingId = req.headers?.['x-request-id'] || req.headers?.['x-correlation-id'];
  return String(incomingId || crypto.randomUUID()).slice(0, 80);
};

const isSafeClientCode = (code) => (
  typeof code === 'string'
  && /^[A-Z][A-Z0-9_]{2,80}$/.test(code)
);

const isPostgresError = (err) => (
  err
  && typeof err.code === 'string'
  && (
    err.severity
    || err.detail
    || err.constraint
    || err.table
    || err.column
    || err.schema
    || err.routine
    || /^[0-9A-Z]{5}$/.test(err.code)
  )
);

const sanitizeZodErrors = (err) => (
  (err.errors || []).map((issue) => ({
    ...(issue.path?.length ? { field: issue.path.join('.') } : {}),
    message: issue.message || 'Valor inválido',
  }))
);

const postgresClientResponse = (err) => {
  switch (err.code) {
    case '23505':
      return {
        statusCode: 409,
        code: 'DUPLICATE_RESOURCE',
        message: 'Ya existe un registro con esos datos.',
      };
    case '23503':
      return {
        statusCode: 409,
        code: 'RELATED_RESOURCE',
        message: 'La operación no se puede completar porque el registro está relacionado con otra información.',
      };
    case '23502':
      return {
        statusCode: 400,
        code: 'REQUIRED_DATA_MISSING',
        message: 'Faltan datos obligatorios.',
      };
    case '23514':
    case '22P02':
    case '22001':
    case '22003':
      return {
        statusCode: 400,
        code: 'INVALID_DATA',
        message: 'Uno de los valores enviados no es válido.',
      };
    case '40001':
    case '40P01':
      return {
        statusCode: 409,
        code: 'RETRY_OPERATION',
        message: 'No se pudo completar la operación. Intenta nuevamente.',
      };
    case '08000':
    case '08003':
    case '08006':
    case '53300':
    case '57P01':
      return {
        statusCode: 503,
        code: 'SERVICE_UNAVAILABLE',
        message: TEMPORARY_UNAVAILABLE_MESSAGE,
      };
    default:
      return {
        statusCode: 500,
        code: 'DATABASE_ERROR',
        message: GENERIC_OPERATION_MESSAGE,
      };
  }
};

const logError = (err, req, requestId, statusCode) => {
  const payload = {
    requestId,
    method: req.method,
    path: req.originalUrl || req.url,
    statusCode,
    errorName: err.name,
    errorCode: err.code,
    message: err.message,
    ...(isPostgresError(err) ? {
      database: {
        code: err.code,
        detail: err.detail,
        schema: err.schema,
        table: err.table,
        column: err.column,
        constraint: err.constraint,
        routine: err.routine,
      },
    } : {}),
    stack: err.stack,
  };

  if (statusCode >= 500 || isPostgresError(err)) {
    console.error('[ERROR]', payload);
    return;
  }

  if (config.nodeEnv === 'development') {
    console.warn('[WARN]', payload);
  }
};

const buildErrorResponse = (err) => {
  if (err.type === 'entity.too.large') {
    return {
      statusCode: 413,
      body: {
        success: false,
        code: 'PAYLOAD_TOO_LARGE',
        message: 'La solicitud excede el tamaño permitido.',
      },
    };
  }

  if (err.type === 'encoding.unsupported' || err.status === 415) {
    return {
      statusCode: 415,
      body: {
        success: false,
        code: 'UNSUPPORTED_MEDIA_TYPE',
        message: 'Tipo de contenido no soportado.',
      },
    };
  }

  if (err.name === 'ZodError') {
    const errors = sanitizeZodErrors(err);
    return {
      statusCode: 400,
      body: {
        success: false,
        code: 'VALIDATION_ERROR',
        message: errors[0]?.message || 'Datos inválidos.',
        errors,
      },
    };
  }

  if (err.name === 'MulterError') {
    return {
      statusCode: 400,
      body: {
        success: false,
        code: 'INVALID_FILE',
        message: 'Archivo inválido o demasiado grande.',
      },
    };
  }

  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return {
      statusCode: 400,
      body: {
        success: false,
        code: 'INVALID_JSON',
        message: 'JSON inválido.',
      },
    };
  }

  if (isPostgresError(err)) {
    const pgResponse = postgresClientResponse(err);
    return {
      statusCode: pgResponse.statusCode,
      body: {
        success: false,
        code: pgResponse.code,
        message: pgResponse.message,
      },
    };
  }

  const statusCode = safeStatusCode(err.statusCode || err.status);
  if (err.isOperational && statusCode < 500) {
    return {
      statusCode,
      body: {
        success: false,
        message: err.message || 'Solicitud inválida.',
        ...(isSafeClientCode(err.code) ? { code: err.code } : {}),
      },
    };
  }

  return {
    statusCode,
    body: {
      success: false,
      code: statusCode === 503 ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_ERROR',
      message: statusCode === 503 ? TEMPORARY_UNAVAILABLE_MESSAGE : GENERIC_SERVER_MESSAGE,
    },
  };
};

const errorMiddleware = (err, req, res, _next) => {
  const requestId = getRequestId(req);
  const { statusCode, body } = buildErrorResponse(err);

  logError(err, req, requestId, statusCode);

  res.setHeader('X-Request-Id', requestId);
  if (err.headers && typeof err.headers === 'object') {
    for (const [name, value] of Object.entries(err.headers)) {
      if (value !== undefined && value !== null) res.setHeader(name, String(value));
    }
  }
  return res.status(statusCode).json({ ...body, requestId });
};

module.exports = { errorMiddleware };
