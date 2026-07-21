const { Router } = require('express');
const ctrl = require('./employee.controller');
const { authenticate, authorizePermission } = require('../../middleware/auth.middleware');
const laborObligationsRoutes = require('../labor-obligations/labor-obligations.routes');

const router = Router();

router.use(authenticate);

router.get('/',     authorizePermission('employees.view'), ctrl.list);
router.get('/:id',  authorizePermission('employees.view'), ctrl.getOne);
router.post('/',    authorizePermission('employees.create'), ctrl.create);
router.put('/:id',  authorizePermission('employees.update'), ctrl.update);
router.delete('/:id', authorizePermission('employees.delete'), ctrl.remove);

// Sub-recurso: obligaciones laborales por empleado
router.use('/:id/labor-obligations', laborObligationsRoutes);

module.exports = router;
