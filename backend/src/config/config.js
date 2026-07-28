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
const awsSesFromLocalPart = cleanEnv(process.env.AWS_SES_FROM_LOCAL_PART, 'no-reply');
const awsSesFromAddress = `${awsSesFromLocalPart}@${awsSesDomain}`;

const config = {
  port: parseInt(process.env.PORT || '3001', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  jwtSecret,
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',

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
  },

  // El navegador siempre consume este backend; aquí se configura el servicio
  // OCR al que se reenvían los comprobantes.
  ocr: {
    scanUrl: process.env.OCR_SCAN_URL || 'http://localhost:8000/ocr/scan',
    movementsScanUrl: process.env.OCR_MOVEMENTS_SCAN_URL || 'http://localhost:8000/ocr/movements/scan',
  },

  frontendUrl: process.env.FRONTEND_URL || 'http://localhost:4200',
};

module.exports = config;
