const { Router } = require('express');
const ctrl = require('./obligation-catalog.controller');
const { authenticate, authorizePermission } = require('../../middleware/auth.middleware');

const router = Router();
router.use(authenticate);

router.get('/',     authorizePermission('labor_obligations.view'), ctrl.listCatalog);
router.post('/',    authorizePermission('labor_obligations.create'), ctrl.createObligation);
router.put('/:id',  authorizePermission('labor_obligations.update'), ctrl.updateObligation);
router.delete('/:id', authorizePermission('labor_obligations.delete'), ctrl.deactivateObligation);

module.exports = router;
