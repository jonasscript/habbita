require('dotenv').config();

// Validar secreto JWT — no permitir el valor default en producción
const jwtSecret = process.env.JWT_SECRET || 'change_this_secret';
if (jwtSecret === 'change_this_secret' && process.env.NODE_ENV === 'production') {
  throw new Error('JWT_SECRET debe estar configurado en variables de entorno en producción');
}

const cleanEnv = (value, fallback = '') => {
  const trimmed = String(value || fallback).trim();
  return trimmed.replace(/^['"]|['"]$/g, '');
};

const awsSesRegion = cleanEnv(process.env.AWS_SES_REGION || process.env.EMAIL_SES_REGION, 'us-east-2');
const awsSesDomain = cleanEnv(process.env.AWS_SES_DOMAIN || process.env.EMAIL_SES_DOMAIN, 'nubbik.com');
const awsSesFromLocalPart = process.env.AWS_SES_FROM_LOCAL_PART;
const awsSesFromAddress = `${awsSesFromLocalPart}@${awsSesDomain}`;
const configuredFrontendOrigins = [...new Set(
  [process.env.FRONTEND_URL, process.env.CORS_ORIGIN]
    .filter(Boolean)
    .flatMap(value => String(value).split(','))
    .map(value => cleanEnv(value))
    .filter(value => value && value !== '*')
)]
  .map(value => {
    try {
      return new URL(value).origin;
    } catch (_) {
      return null;
    }
  })
  .filter(Boolean);
const frontendUrl = configuredFrontendOrigins[0] || 'http://localhost:4200';
const frontendOrigins = [...new Set(
  configuredFrontendOrigins.length ? configuredFrontendOrigins : [frontendUrl]
)];
const trustProxy = cleanEnv(process.env.TRUST_PROXY, '');
const positiveIntEnv = (name, fallback) => {
  const parsed = parseInt(process.env[name] || fallback, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};
const boolEnv = (name, fallback = true) => {
  const value = process.env[name];
  if (value === undefined || value === null || value === '') return fallback;
  return ['true', '1', 'yes', 'on'].includes(String(value).trim().toLowerCase());
};

const config = {
  port: parseInt(process.env.PORT || '3001', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  jwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  requestBodyLimit: cleanEnv(process.env.REQUEST_BODY_LIMIT, '10mb'),
  inputValidation: {
    maxPathLength: positiveIntEnv('INPUT_MAX_PATH_LENGTH', 2048),
    maxSegmentLength: positiveIntEnv('INPUT_MAX_SEGMENT_LENGTH', 255),
    maxQueryKeys: positiveIntEnv('INPUT_MAX_QUERY_KEYS', 80),
    maxBodyKeys: positiveIntEnv('INPUT_MAX_BODY_KEYS', 400),
    maxKeyLength: positiveIntEnv('INPUT_MAX_KEY_LENGTH', 80),
    maxQueryValueLength: positiveIntEnv('INPUT_MAX_QUERY_VALUE_LENGTH', 1000),
    maxBodyValueLength: positiveIntEnv('INPUT_MAX_BODY_VALUE_LENGTH', 12000),
    maxArrayLength: positiveIntEnv('INPUT_MAX_ARRAY_LENGTH', 1000),
    maxDepth: positiveIntEnv('INPUT_MAX_DEPTH', 8),
  },
  rateLimit: {
    enabled: boolEnv('RATE_LIMIT_ENABLED', process.env.NODE_ENV !== 'test'),
    windowMinutes: positiveIntEnv('RATE_LIMIT_WINDOW_MINUTES', 15),
    generalMax: positiveIntEnv('RATE_LIMIT_GENERAL_MAX', 300),
    authMax: positiveIntEnv('RATE_LIMIT_AUTH_MAX', 60),
    sensitiveMax: positiveIntEnv('RATE_LIMIT_SENSITIVE_MAX', 60),
    uploadMax: positiveIntEnv('RATE_LIMIT_UPLOAD_MAX', 20),
    blockMinutes: positiveIntEnv('RATE_LIMIT_BLOCK_MINUTES', 15),
    retentionDays: positiveIntEnv('RATE_LIMIT_RETENTION_DAYS', 30),
  },

  email: {
    delivery: 'SES',
    host: cleanEnv(process.env.EMAIL_HOST, `email-smtp.${awsSesRegion}.amazonaws.com`),
    port: parseInt(process.env.EMAIL_PORT || '587', 10),
    user: cleanEnv(process.env.EMAIL_USER || process.env.AWS_SES_SMTP_USER),
    pass: cleanEnv(process.env.EMAIL_PASS || process.env.AWS_SES_SMTP_PASSWORD),
    from: `${cleanEnv(process.env.AWS_SES_FROM_NAME || process.env.EMAIL_FROM_NAME, 'Nubbik')} <${awsSesFromAddress}>`,
    authMethod: 'PASSWORD',
    ses: {
      region: awsSesRegion,
      domain: awsSesDomain,
      fromAddress: awsSesFromAddress,
      fromName: cleanEnv(process.env.AWS_SES_FROM_NAME || process.env.EMAIL_FROM_NAME, 'Nubbik'),
    },
  },

  cloudinary: {
    cloudName: process.env.CLOUDINARY_CLOUD_NAME || '',
    apiKey: process.env.CLOUDINARY_API_KEY || '',
    apiSecret: process.env.CLOUDINARY_API_SECRET || '',
    folder: cleanEnv(process.env.CLOUDINARY_FOLDER, 'condominio'),
    agreementsFolder: cleanEnv(process.env.CLOUDINARY_AGREEMENTS_FOLDER, 'vicrieel'),
  },

  // El navegador siempre consume este backend; aquí se configura el servicio
  // OCR al que se reenvían los comprobantes.
  ocr: {
    scanUrl: process.env.OCR_SCAN_URL || 'http://localhost:8000/ocr/scan',
    movementsScanUrl: process.env.OCR_MOVEMENTS_SCAN_URL || 'http://localhost:8000/ocr/movements/scan',
  },

  frontendUrl,
  frontendOrigins,
  trustProxy,
};

module.exports = config;
