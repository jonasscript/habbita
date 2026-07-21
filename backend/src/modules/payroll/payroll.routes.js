const { Router } = require('express');
const ctrl = require('./payroll.controller');
const { authenticate, authorizePermission } = require('../../middleware/auth.middleware');

const router = Router();
router.use(authenticate);

router.get('/periods',                              authorizePermission('payroll.view'), ctrl.listPeriods);
router.post('/periods',                             authorizePermission('payroll.create'), ctrl.createPeriod);
router.get('/periods/:periodId',                    authorizePermission('payroll.view'), ctrl.getPeriod);
router.get('/periods/:periodId/details',            authorizePermission('payroll.view'), ctrl.listDetails);
router.post('/periods/:periodId/generate',          authorizePermission('payroll.generate'), ctrl.generatePayroll);
router.put('/periods/:periodId/details/:employeeId', authorizePermission('payroll.update'), ctrl.updateDetail);
router.post('/periods/:periodId/close',             authorizePermission('payroll.close'), ctrl.closePeriod);
router.get('/details/:detailId/pdf',                authorizePermission('payroll.download_pdf'), ctrl.downloadPdf);

module.exports = router;
