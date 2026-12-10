const express = require('express');
const router = express.Router();
const purchaseOrderController = require('../controllers/purchaseOrder.controller');
const { authenticate, authorize } = require('../middlewares/auth');
const { validate } = require('../middlewares/validator');
const { body } = require('express-validator');

router.use(authenticate);
const READ_ANY = (own) => [own, 'deals.read', 'operations.read', 'operations.update', 'accounting.read', 'invoices.generate', 'outbound.read', 'driver.app', 'orders.modify', 'reports.read'];

router.get('/', authorize(...READ_ANY('purchase_orders.read')), purchaseOrderController.getAll);
router.get('/:id/pickup-request/prefill', purchaseOrderController.getPickupRequestPrefill);
router.get('/:id/pickup-request', purchaseOrderController.getPickupRequest);
router.get('/:id', authorize(...READ_ANY('purchase_orders.read')), purchaseOrderController.getById);
router.post('/', purchaseOrderController.create);
router.put('/:id', purchaseOrderController.update);
router.post('/:id/approve', authorize('purchase_orders.approve'), [
  body('requestedPickupDate').optional({ nullable: true }).isISO8601().withMessage('Requested pickup date must be a valid date'),
  validate,
], purchaseOrderController.approve);
router.post('/:id/request-approval', authorize('purchase_orders.update'), [
  body('requestedPickupDate').optional({ nullable: true }).isISO8601().withMessage('Requested pickup date must be a valid date'),
  validate,
], purchaseOrderController.requestApproval);
router.post('/:id/confirm-pickup-date', authorize('operations.update', 'operations.read'), purchaseOrderController.confirmPickupDate);
router.post('/:id/request-pickup-reschedule', authorize('operations.update', 'operations.read'), [
  body('note').optional({ nullable: true }).isString(),
  validate,
], purchaseOrderController.requestPickupReschedule);
router.post('/:id/reschedule-pickup-date', authorize('purchase_orders.update'), [
  body('pickupDate').isISO8601().withMessage('Pickup date must be a valid date'),
  validate,
], purchaseOrderController.reschedulePickupDate);
router.delete('/:id', purchaseOrderController.remove);

module.exports = router;
