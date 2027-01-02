const express = require('express');
const ctrl = require('../controllers/asset.controller');
const { authenticate, authorize } = require('../middlewares/auth');
const { uploadMultiple } = require('../middlewares/upload');
const multer = require('multer');

// The Excel file is read straight from memory (5 MB at most) and never stored.
const sheetUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

const router = express.Router();
router.use(authenticate);

router.get('/', authorize('assets.read'), ctrl.list);
router.get('/sales', authorize('assets.read'), ctrl.salesReport);
router.get('/sales/export', authorize('assets.read'), ctrl.salesExport);
router.get('/eligible-for-sale', authorize('outbound.update', 'assets.read'), ctrl.eligibleForSale);
router.get('/spec-labels', authorize('assets.read'), ctrl.specLabels);
router.get('/check-serial', authorize('assets.read'), ctrl.checkSerial);
router.get('/import-template', authorize('assets.create'), ctrl.importTemplate);
router.post('/batch/:batchId/import', authorize('assets.create'), sheetUpload.single('file'), ctrl.importAssets);
router.get('/batch/:batchId', authorize('assets.read'), ctrl.forBatch);
router.post('/batch/:batchId', authorize('assets.create'), ctrl.create);
router.get('/:id', authorize('assets.read'), ctrl.getById);
router.get('/:id/qr', authorize('assets.read'), ctrl.qr);
router.put('/:id', authorize('assets.update'), ctrl.update);
router.post('/:id/status', authorize('assets.update'), ctrl.setStatus);
router.post('/:id/photos', authorize('assets.create', 'assets.update'), uploadMultiple('photos', 10), ctrl.addPhotos);
router.delete('/:id/photos/:photoId', authorize('assets.update'), ctrl.removePhoto);

module.exports = router;
