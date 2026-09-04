const { Router } = require('express');
const {
  login,
  me,
  refresh,
  logout,
  changePassword,
} = require('./auth.controller');
const { authenticate } = require('../../middleware/auth.middleware');
const { validateSessionOrigin } = require('../../utils/session-cookies');

const router = Router();

router.post('/login',            validateSessionOrigin, login);
router.post('/refresh',          validateSessionOrigin, refresh);
router.post('/logout',           validateSessionOrigin, logout);
router.get('/me',                authenticate, me);
router.patch('/change-password', authenticate, changePassword);

module.exports = router;
