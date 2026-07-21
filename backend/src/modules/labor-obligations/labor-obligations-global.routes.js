const { Router } = require('express');
const ctrl = require('./labor-obligations.controller');
const { authenticate, authorizePermission } = require('../../middleware/auth.middleware');

const router = Router();
router.use(authenticate);

// GET /labor-obligations  — lista global de empleados con sus obligaciones
router.get('/', authorizePermission('labor_obligations.view'), ctrl.listAll);

// GET /labor-obligations/payment-records  — historial de pagos mensuales
router.get('/payment-records', authorizePermission('labor_obligations.view'), ctrl.listPaymentRecords);

module.exports = router;
