const QRCode = require('qrcode');
const { appLink } = require('../utils/qrLink');
const service = require('../services/asset.service');
const ApiError = require('../utils/apiError');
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
const importTemplate = asyncHandler(async (req, res) => {
  const sample = ['1', 'true'].includes(String(req.query.sample || ''));
  const buf = await service.importTemplate(req.tenant.id, sample);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${sample ? 'asset-import-sample.xlsx' : 'asset-import-template.xlsx'}"`);
  return res.send(buf);
});
const importAssets = asyncHandler(async (req, res) => {
  if (!req.file?.buffer) throw ApiError.badRequest('Choose the Excel file to upload');
  const dryRun = !['0', 'false'].includes(String(req.query.dryRun ?? '1'));
  const out = await service.importAssets(req.tenant.id, req.params.batchId, req.file.buffer, req.user, typeIds(req), dryRun);
  return ApiResponse.success(res, out, dryRun ? 'File checked' : `${out.created} assets recorded`);
});
const create = asyncHandler(async (req, res) => ApiResponse.created(res, await service.create(req.tenant.id, req.params.batchId, req.body, req.user, typeIds(req)), 'Asset recorded'));
const getById = asyncHandler(async (req, res) => ApiResponse.success(res, await service.getById(req.tenant.id, req.params.id, typeIds(req))));
const update = asyncHandler(async (req, res) => ApiResponse.success(res, await service.update(req.tenant.id, req.params.id, req.body, req.user, typeIds(req)), 'Asset saved'));
const setStatus = asyncHandler(async (req, res) => {
  // Selling is done by operations; roles that cannot see prices (the IT Technician) record assets but do not sell them.
  if (req.body.status === 'sold' && !(req.access || req.user?.access)?.has?.('outbound.update')) throw ApiError.forbidden('Only operations can record the sale of an asset');
  return ApiResponse.success(res, await service.setStatus(req.tenant.id, req.params.id, req.body.status, req.body.note, req.user, typeIds(req), { price: req.body.price, buyerCompanyId: req.body.buyerCompanyId, soldAt: req.body.soldAt, currency: req.body.currency }), 'Status changed');
});
const addPhotos = asyncHandler(async (req, res) => ApiResponse.success(res, await service.addPhotos(req.tenant.id, req.params.id, req.files || [], req.user, typeIds(req)), 'Photos added'));
const removePhoto = asyncHandler(async (req, res) => ApiResponse.success(res, await service.removePhoto(req.tenant.id, req.params.id, req.params.photoId, req.user, typeIds(req)), 'Photo removed'));

/** QR label image; it encodes the address of the asset page, so a phone camera opens it. */
const qr = asyncHandler(async (req, res) => {
  const asset = await service.getById(req.tenant.id, req.params.id, typeIds(req));
  const png = await QRCode.toBuffer(appLink(req, `/erp/assets/${asset.id}`), { width: 320, margin: 1 });
  res.type('png').send(png);
});

const showMoney = (req) => !((req.access || req.user?.access)?.hidesField?.('financials'));

const salesReport = asyncHandler(async (req, res) => {
  const pagination = getPaginationParams(req.query.page, req.query.pageSize);
  const r = await service.salesReport(req.tenant.id, { ...req.query, ...pagination }, { typeIds: typeIds(req), showMoney: showMoney(req) });
  return ApiResponse.paginated(res, r.rows, { page: pagination.page, pageSize: pagination.pageSize, totalItems: r.total, summary: { totals: r.totals, showMoney: r.showMoney } });
});

const csvCell = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const salesExport = asyncHandler(async (req, res) => {
  const r = await service.salesReport(req.tenant.id, req.query, { typeIds: typeIds(req), showMoney: showMoney(req), all: true });
  const head = ['Date', 'Sales person', 'Pickup name', 'Asset code', 'Item name', 'Serial number', 'Condition', 'Buyer name', 'Gatepass', ...(r.showMoney ? ['Price', 'Currency'] : []), 'Prepared by'];
  const lines = r.rows.map((x) => [x.date ? new Date(x.date).toISOString().slice(0, 10) : '', x.salesPerson, x.pickupName, x.assetCode, [x.itemName, x.make, x.model].filter(Boolean).join(' '), x.serialNumber, x.condition ? `Grade ${x.condition}` : '', x.buyerName, x.gatepass, ...(r.showMoney ? [x.price, x.currency] : []), x.preparedBy].map(csvCell).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="asset-sales-report.csv"');
  return res.send(`\ufeff${[head.map(csvCell).join(','), ...lines].join('\r\n')}`);
});

const eligibleForSale = asyncHandler(async (req, res) => ApiResponse.success(res, await service.eligibleForSale(req.tenant.id, { search: req.query.search, excludeOutboundId: req.query.excludeOutboundId })));

module.exports = { salesReport, salesExport, eligibleForSale, list, specLabels, checkSerial, forBatch, importTemplate, importAssets, create, getById, update, setStatus, addPhotos, removePhoto, qr };
