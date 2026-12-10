const express = require('express');
const router = express.Router();
const materialTypeController = require('../controllers/materialType.controller');
const { authenticate, authorize } = require('../middlewares/auth');

router.get('/', authenticate, materialTypeController.getAll);
// Anyone who records GRNs (or manages settings) can add a material type from the dropdown.
router.post('/', authenticate, authorize('settings.manage', 'grn.create', 'grn.update'), materialTypeController.create);

module.exports = router;
