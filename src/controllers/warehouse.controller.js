const QRCode = require('qrcode');
const { appLink } = require('../utils/qrLink');
const service = require('../services/warehouse.service');
const ApiResponse = require('../utils/apiResponse');
const { asyncHandler } = require('../middlewares/errorHandler');
const { getPaginationParams } = require('../utils/helpers');

const MANAGER_ROLES = ['super_admin', 'admin', 'tenant_admin', 'operations_manager'];
const isManager = (req) => MANAGER_ROLES.includes(req.user?.role?.name);
/** Material type ids this user is limited to (Roles > Data scope), or null for no limit. */
const typeIds = (req) => (req.access || req.user?.access)?.materialTypeIds?.() ?? null;

const meta = asyncHandler(async (req, res) => ApiResponse.success(res, {
  statuses: service.STATUSES,
  categories: Object.fromEntries(Object.entries(service.CATEGORIES).map(([k, v]) => [k, v.label])),
  actions: Object.fromEntries(Object.entries(service.ACTIONS).map(([k, v]) => [k, v.label])),
  tagGroups: service.TAG_GROUPS,
  materialTypeIds: typeIds(req),
}));

const filterOptions = asyncHandler(async (req, res) => ApiResponse.success(res, await service.filterOptions(req.tenant.id, typeIds(req))));
const dashboard = asyncHandler(async (req, res) => {
  const access = req.access || req.user?.access;
  const data = await require('../services/inventoryDashboard.service').build(req.tenant.id, { days: req.query.days, uom: req.query.uom }, { typeIds: typeIds(req), showMoney: !(access?.hidesField?.('financials')) });
  return ApiResponse.success(res, data);
});
const summary = asyncHandler(async (req, res) => ApiResponse.success(res, await service.summary(req.tenant.id, typeIds(req))));

const tags = asyncHandler(async (req, res) => ApiResponse.success(res, await service.listTags(req.tenant.id)));
const createTag = asyncHandler(async (req, res) => ApiResponse.created(res, await service.createTag(req.tenant.id, req.body), 'Tag created'));

const list = asyncHandler(async (req, res) => {
  const pagination = getPaginationParams(req.query.page, req.query.pageSize);
  const result = await service.list(req.tenant.id, { ...req.query, ...pagination, typeIds: typeIds(req), userId: req.user.id });
  return ApiResponse.paginated(res, result.batches, { page: pagination.page, pageSize: pagination.pageSize, totalItems: result.total, summary: result.summary });
});

const getById = asyncHandler(async (req, res) => {
  await service.assertBatchAccess(req.tenant.id, req.params.id, typeIds(req));
  return ApiResponse.success(res, await service.getById(req.tenant.id, req.params.id));
});
const scan = asyncHandler(async (req, res) => {
  const found = await service.scan(req.tenant.id, req.query.code);
  await service.assertBatchAccess(req.tenant.id, found.id, typeIds(req));
  return ApiResponse.success(res, found);
});
const guard = (fn) => asyncHandler(async (req, res) => {
  await service.assertBatchAccess(req.tenant.id, req.params.id, typeIds(req));
  return fn(req, res);
});
const addTag = guard(async (req, res) => ApiResponse.success(res, await service.addTag(req.tenant.id, req.params.id, req.body.tagId, req.user), 'Tag added'));
const removeTag = guard(async (req, res) => ApiResponse.success(res, await service.removeTag(req.tenant.id, req.params.id, req.params.tagId, req.user, isManager(req)), 'Tag removed'));
const action = guard(async (req, res) => ApiResponse.success(res, await service.performAction(req.tenant.id, req.params.id, req.user, req.body, isManager(req)), 'Recorded'));
const split = guard(async (req, res) => ApiResponse.success(res, await service.split(req.tenant.id, req.params.id, req.user, req.body.groups), 'Batch split'));
const handover = guard(async (req, res) => ApiResponse.success(res, await service.handover(req.tenant.id, req.params.id, req.user, req.body), 'Handed over to the IT Technician'));
const technicians = asyncHandler(async (req, res) => ApiResponse.success(res, await service.listTechnicians(req.tenant.id)));

/** QR code image for the label; it encodes the address of the batch page, so a phone camera opens it. */
const qr = asyncHandler(async (req, res) => {
  await service.assertBatchAccess(req.tenant.id, req.params.id, typeIds(req));
  const batch = await service.getById(req.tenant.id, req.params.id);
  const png = await QRCode.toBuffer(appLink(req, `/erp/warehouse/batch/${batch.id}`), { width: 320, margin: 1 });
  res.set('Content-Type', 'image/png');
  res.set('Cache-Control', 'private, max-age=3600');
  return res.send(png);
});

module.exports = {
  dashboard, meta, filterOptions, summary, tags, createTag, list, getById, scan, addTag, removeTag, action, split, handover, technicians, qr };
