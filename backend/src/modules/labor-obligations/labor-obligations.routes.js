const { Router } = require('express');
const ctrl = require('./labor-obligations.controller');
const { authenticate, authorizePermission } = require('../../middleware/auth.middleware');

const router = Router({ mergeParams: true }); // mergeParams to access :id from parent

router.use(authenticate);

router.get('/',  authorizePermission('labor_obligations.view'), ctrl.getByEmployee);
router.put('/',  authorizePermission('labor_obligations.update'), ctrl.upsert);

module.exports = router;
