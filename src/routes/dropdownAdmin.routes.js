const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/dropdownAdmin.controller');
const { authenticate, authorize } = require('../middlewares/auth');

router.use(authenticate, authorize('settings.manage'));

router.get('/', ctrl.listCategories);
router.get('/:key', ctrl.listValues);
router.post('/:key', ctrl.addValue);
router.put('/:key/reorder', ctrl.reorder);
router.put('/:key/:id', ctrl.updateValue);
// Values are never deleted: hide them instead (PUT with { active: false }).

module.exports = router;
