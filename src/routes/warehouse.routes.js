const express = require('express');
const router = express.Router();
const controller = require('../controllers/warehouse.controller');
const { authenticate, authorize } = require('../middlewares/auth');

router.use(authenticate);

router.get('/meta', authorize('warehouse.read', 'grn.read'), controller.meta);
router.get('/filter-options', authorize('warehouse.read', 'grn.read'), controller.filterOptions);
router.get('/dashboard', authorize('warehouse.dashboard'), controller.dashboard);
router.get('/summary', authorize('warehouse.read', 'grn.read'), controller.summary);
router.get('/tags', authorize('warehouse.read', 'grn.read'), controller.tags);
router.post('/tags', authorize('warehouse.update', 'grn.update'), controller.createTag);
router.get('/scan', authorize('warehouse.read', 'grn.read'), controller.scan);
router.get('/batches', authorize('warehouse.read', 'grn.read'), controller.list);
router.get('/batches/:id', authorize('warehouse.read', 'grn.read'), controller.getById);
router.get('/batches/:id/qr', authorize('warehouse.read', 'grn.read'), controller.qr);
router.post('/batches/:id/tags', authorize('warehouse.update', 'grn.update'), controller.addTag);
router.delete('/batches/:id/tags/:tagId', authorize('warehouse.update', 'grn.update'), controller.removeTag);
router.post('/batches/:id/actions', authorize('warehouse.update', 'grn.update'), controller.action);
router.post('/batches/:id/split', authorize('warehouse.update', 'grn.update'), controller.split);
router.get('/technicians', authorize('warehouse.read', 'grn.read'), controller.technicians);
router.post('/batches/:id/handover', authorize('warehouse.update', 'grn.update'), controller.handover);

module.exports = router;
