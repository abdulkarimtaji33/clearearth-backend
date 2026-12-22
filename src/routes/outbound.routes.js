const express = require('express');
const router = express.Router();
const ctrl = require('../controllers/outbound.controller');
const { authenticate, authorize } = require('../middlewares/auth');

router.use(authenticate);

// Outbound entries are created from warehouse batches.
router.get('/', authorize('outbound.read'), ctrl.list);
router.get('/parties', authorize('outbound.read'), ctrl.parties);
router.get('/available-batches', authorize('outbound.update'), ctrl.availableBatches);
router.post('/', authorize('outbound.update'), ctrl.create);
router.get('/:id', authorize('outbound.read'), ctrl.getById);
router.get('/:id/gatepass', authorize('outbound.read'), ctrl.getPdf);
router.put('/:id/gatepass-tags', authorize('outbound.update'), ctrl.gatepassTags);
router.patch('/:id', authorize('outbound.update'), ctrl.update);
router.post('/:id/delivery-date', authorize('outbound.update'), ctrl.setDeliveryDate);
router.post('/:id/delivery-request', authorize('outbound.schedule'), ctrl.requestDelivery);
router.post('/:id/confirm-delivery', authorize('outbound.update', 'outbound.schedule'), ctrl.confirmDelivery);
router.post('/:id/request-reschedule', authorize('outbound.update'), ctrl.requestReschedule);

module.exports = router;
