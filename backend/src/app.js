require('dotenv').config();
require('express-async-errors');

const express = require('express');
const cors    = require('cors');
const cookieParser = require('cookie-parser');
const helmet  = require('helmet');
const morgan  = require('morgan');
const config  = require('./config/config');
const {
  validateParsedInput,
  validateRequestEnvelope,
} = require('./middleware/input-validation.middleware');
const { createApiRateLimiter } = require('./middleware/rate-limit.middleware');

const authRoutes         = require('./modules/auth/auth.routes');
const userRoutes         = require('./modules/users/user.routes');
const employeeRoutes     = require('./modules/employees/employee.routes');
const departmentRoutes   = require('./modules/employees/department.routes');
const payrollRoutes      = require('./modules/payroll/payroll.routes');
const vacationRoutes     = require('./modules/vacations/vacation.routes');
const shiftRoutes        = require('./modules/shifts/shift.routes');
const announcementRoutes = require('./modules/announcements/announcement.routes');
const condominiumRoutes  = require('./modules/condominium/condominium.routes');
const ownerRoutes        = require('./modules/owner/owner.routes');
const laborObligationsRoutes = require('./modules/labor-obligations/labor-obligations-global.routes');
const obligationCatalogRoutes = require('./modules/labor-obligations/obligation-catalog.routes');
const rbacRoutes         = require('./modules/security/rbac.routes');

const { errorMiddleware } = require('./middleware/error.middleware');

const app = express();

if (config.trustProxy) {
  app.set('trust proxy', config.trustProxy === 'true' ? 1 : config.trustProxy);
}
app.set('query parser', 'simple');

const corsOptions = {
  origin(origin, callback) {
    if (!origin || config.frontendOrigins.includes(origin)) {
      callback(null, true);
      return;
    }
    callback(new Error('Origen no permitido por CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
};

// ── Seguridad y parseo ────────────────────────────────────────
app.use(helmet({ referrerPolicy: false }));
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(cookieParser());
app.use(validateRequestEnvelope);
app.use(createApiRateLimiter(config));
app.use(express.json({ limit: config.requestBodyLimit }));
app.use(express.urlencoded({ extended: false, limit: config.requestBodyLimit }));
app.use(validateParsedInput);

if (config.nodeEnv !== 'test') {
  app.use(morgan('dev'));
}

// ── Rutas ─────────────────────────────────────────────────────
const registerApiRoutes = (base) => {
  app.use(`${base}/auth`,          authRoutes);
  app.use(`${base}/users`,         userRoutes);
  app.use(`${base}/employees`,     employeeRoutes);
  app.use(`${base}/departments`,   departmentRoutes);
  app.use(`${base}/payroll`,       payrollRoutes);
  app.use(`${base}/vacations`,     vacationRoutes);
  app.use(`${base}/shifts`,        shiftRoutes);
  app.use(`${base}/announcements`, announcementRoutes);
  app.use(`${base}/condominium`,   condominiumRoutes);
  app.use(`${base}/owner`,         ownerRoutes);
  app.use(`${base}/labor-obligations`, laborObligationsRoutes);
  app.use(`${base}/obligation-catalog`, obligationCatalogRoutes);
  app.use(`${base}`,               rbacRoutes);
};

registerApiRoutes('/api/v1');
registerApiRoutes('/api');
registerApiRoutes('/nubbik/api/v1');
registerApiRoutes('/nubbik');

registerApiRoutes('/porton_del_rio_api/api/v1');
registerApiRoutes('/porton_del_rio_api');


registerApiRoutes('/nubbik-vicrieel-api-prod/api/v1');
registerApiRoutes('/nubbik-vicrieel-api-prod');

registerApiRoutes('/nubbik-api-demo/api/v1');
registerApiRoutes('/nubbik-api-demo');
registerApiRoutes('');

// ── Health check ──────────────────────────────────────────────
app.get([
  '/',
  '/health',
  '/api/v1',
  '/nubbik',
  '/nubbik/',
  '/nubbik/health',
  '/nubbik/api/v1',
  '/nubbik/api/v1/health',
  
  
  
  '/nubbik-vicrieel-api-prod',
  '/nubbik-vicrieel-api-prod/',
  '/nubbik-vicrieel-api-prod/health',
  '/nubbik-vicrieel-api-prod/api/v1',
  '/nubbik-vicrieel-api-prod/api/v1/health',


   '/porton_del_rio_api',
  '/porton_del_rio_api/',
  '/porton_del_rio_api/health',
  '/porton_del_rio_api/api/v1',
  '/porton_del_rio_api/api/v1/health',
   
  
  '/nubbik-api-demo',
  '/nubbik-api-demo/',
  '/nubbik-api-demo/health',
  '/nubbik-api-demo/api/v1',
  '/nubbik-api-demo/api/v1/health',
], (_req, res) => res.json({ status: 'ok', name: 'nubbik' }));

// ── 404 ───────────────────────────────────────────────────────
app.use((_req, res) => res.status(404).json({ success: false, message: 'Ruta no encontrada' }));

// ── Error handler global ──────────────────────────────────────
app.use(errorMiddleware);

module.exports = app;
