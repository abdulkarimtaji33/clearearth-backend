const QRCode = require('qrcode');
const { appLink } = require('../utils/qrLink');
const service = require('../services/asset.service');
const ApiResponse = require('../utils/apiResponse');
const { asyncHandler } = require('../middlewares/errorHandler');
const { getPaginationParams } = require('../utils/helpers');

/** Material type ids this user is limited to (Roles > Data scope), or null for no limit. */
const typeIds = (req) => (req.access || req.user?.access)?.materialTypeIds?.() ?? null;

const list = asyncHandler(async (req, res) => {
  const pagination = getPaginationParams(req.query.page, req.query.pageSize);
  const result = await service.list(req.tenant.id, { ...req.query, ...pagination }, typeIds(req));
  return ApiResponse.paginated(res, result.assets, { page: pagination.page, pageSize: pagination.pageSize, totalItems: result.total, summary: result.summary });
});

const specLabels = asyncHandler(async (req, res) => ApiResponse.success(res, await service.specLabels(req.tenant.id)));
const checkSerial = asyncHandler(async (req, res) => ApiResponse.success(res, { usedBy: await service.serialInUse(req.tenant.id, req.query.serial, req.query.exceptId) }));
const forBatch = asyncHandler(async (req, res) => ApiResponse.success(res, await service.forBatch(req.tenant.id, req.params.batchId, typeIds(req))));
const create = asyncHandler(async (req, res) => ApiResponse.created(res, await service.create(req.tenant.id, req.params.batchId, req.body, req.user, typeIds(req)), 'Asset recorded'));
const getById = asyncHandler(async (req, res) => ApiResponse.success(res, await service.getById(req.tenant.id, req.params.id, typeIds(req))));
const update = asyncHandler(async (req, res) => ApiResponse.success(res, await service.update(req.tenant.id, req.params.id, req.body, req.user, typeIds(req)), 'Asset saved'));
const setStatus = asyncHandler(async (req, res) => ApiResponse.success(res, await service.setStatus(req.tenant.id, req.params.id, req.body.status, req.body.note, req.user, typeIds(req)), 'Status changed'));
const addPhotos = asyncHandler(async (req, res) => ApiResponse.success(res, await service.addPhotos(req.tenant.id, req.params.id, req.files || [], req.user, typeIds(req)), 'Photos added'));
const removePhoto = asyncHandler(async (req, res) => ApiResponse.success(res, await service.removePhoto(req.tenant.id, req.params.id, req.params.photoId, req.user, typeIds(req)), 'Photo removed'));

/** QR label image; it encodes the address of the asset page, so a phone camera opens it. */
const qr = asyncHandler(async (req, res) => {
  const asset = await service.getById(req.tenant.id, req.params.id, typeIds(req));
  const png = await QRCode.toBuffer(appLink(req, `/erp/assets/${asset.id}`), { width: 320, margin: 1 });
  res.type('png').send(png);
});

module.exports = { list, specLabels, checkSerial, forBatch, create, getById, update, setStatus, addPhotos, removePhoto, qr };
