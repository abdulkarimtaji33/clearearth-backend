/**
 * Work Order Controller
 */
const path = require('path');
const config = require('../config');
const workOrderService = require('../services/workOrder.service');
const ApiResponse = require('../utils/apiResponse');
const { asyncHandler } = require('../middlewares/errorHandler');
const { getPaginationParams } = require('../utils/helpers');
const { shouldHideDealFinancials, sanitizeDealPayload } = require('../utils/dealFinancials');
const { getFileUrl } = require('../middlewares/upload');

const sanitizeWorkOrderDeal = (workOrder, hideFinancials) => {
  if (!hideFinancials || !workOrder) return workOrder;
  const plain = workOrder.get ? workOrder.get({ plain: true }) : { ...workOrder };
  if (plain.deal) plain.deal = sanitizeDealPayload(plain.deal, true);
  return plain;
};

const getAll = asyncHandler(async (req, res) => {
  const { page, pageSize, search, dealId, status, overdue, assignedTo, unassigned, sort, dateFrom, dateTo } = req.query;
  const pagination = getPaginationParams(page, pageSize);
  const result = await workOrderService.getAll(req.tenant.id, {
    ...pagination,
    search,
    dealId,
    status,
    overdue: overdue === 'true',
    unassigned: unassigned === 'true',
    assignedTo,
    sort,
    dateFrom,
    dateTo,
  });
  return ApiResponse.paginated(res, result.workOrders, {
    page: pagination.page,
    pageSize: pagination.pageSize,
    totalItems: result.total,
  });
});

const getById = asyncHandler(async (req, res) => {
  const workOrder = await workOrderService.getById(req.tenant.id, req.params.id);
  const hideFinancials = shouldHideDealFinancials(req);
  return ApiResponse.success(res, sanitizeWorkOrderDeal(workOrder, hideFinancials));
});

const create = asyncHandler(async (req, res) => {
  // Creating work orders is governed by the operations.create permission (enforced on the route)
  const scope = { userId: req.user?.id };
  const workOrder = await workOrderService.create(req.tenant.id, req.body, scope);
  return ApiResponse.created(res, workOrder, 'Work order created successfully');
});

const update = asyncHandler(async (req, res) => {
  const workOrder = await workOrderService.update(req.tenant.id, req.params.id, { ...req.body, _actorUser: req.user });
  return ApiResponse.success(res, workOrder, 'Work order updated successfully');
});

const updateTaskStatus = asyncHandler(async (req, res) => {
  const { status } = req.body;
  const task = await workOrderService.updateTaskStatus(req.tenant.id, req.params.id, req.params.taskId, status);
  return ApiResponse.success(res, task, 'Task status updated');
});

const updateTaskNotes = asyncHandler(async (req, res) => {
  const { notes } = req.body;
  const task = await workOrderService.updateTaskNotes(req.tenant.id, req.params.id, req.params.taskId, notes);
  return ApiResponse.success(res, task, 'Task notes updated');
});

const getTaskPickupNote = asyncHandler(async (req, res) => {
  const data = await require('../services/pickupNote.service').getForWorkOrder(req.tenant.id, req.params.id, req.params.taskId);
  return ApiResponse.success(res, data);
});

const saveTaskPickupNote = asyncHandler(async (req, res) => {
  const data = await require('../services/pickupNote.service').saveForWorkOrder(req.tenant.id, req.params.id, req.params.taskId, req.body);
  return ApiResponse.success(res, data, 'Pick-up note saved');
});

const updateTaskAssignment = asyncHandler(async (req, res) => {
  const { assignedTo, assigneeIds, helperIds, vehicleId, overrideReason } = req.body;
  // The vehicle is checked first (double bookings, papers, licence) so a refused vehicle leaves the task unchanged.
  if (vehicleId !== undefined) {
    const driverId = Array.isArray(assigneeIds) ? assigneeIds[0] : assignedTo;
    await require('../services/fleet/trip.service').syncPickup(
      req.tenant.id, req.params.taskId, { vehicleId: vehicleId || null, driverId: driverId || null, overrideReason }, req.user
    );
  }
  const task = await workOrderService.updateTaskAssignment(
    req.tenant.id, req.params.id, req.params.taskId, Array.isArray(assigneeIds) ? assigneeIds : assignedTo, helperIds
  );
  return ApiResponse.success(res, task, 'Task assignment updated');
});

const updateTaskExpenses = asyncHandler(async (req, res) => {
  const rows = await workOrderService.updateTaskExpenses(
    req.tenant.id, req.params.id, req.params.taskId, req.body.expenses, req.user
  );
  return ApiResponse.success(res, rows, 'Task expenses updated');
});

const remove = asyncHandler(async (req, res) => {
  await workOrderService.remove(req.tenant.id, req.params.id);
  return ApiResponse.success(res, null, 'Work order deleted successfully');
});

// ---- Task evidence (completion) files ----

const listTaskFiles = asyncHandler(async (req, res) => {
  const files = await workOrderService.listTaskFiles(req.tenant.id, req.params.id, req.params.taskId);
  return ApiResponse.success(res, files);
});

const uploadTaskFiles = asyncHandler(async (req, res) => {
  const files = (req.files || []).map((f) => {
    const relativePath = path.relative(config.upload.path, f.path).replace(/\\/g, '/');
    return { imageUrl: getFileUrl(relativePath), originalName: f.originalname };
  });
  const rows = await workOrderService.addTaskFiles(req.tenant.id, req.params.id, req.params.taskId, files);
  return ApiResponse.success(res, rows, 'Evidence uploaded');
});

const deleteTaskFile = asyncHandler(async (req, res) => {
  await workOrderService.deleteTaskFile(req.tenant.id, req.params.id, req.params.taskId, req.params.fileId);
  return ApiResponse.success(res, null, 'Evidence removed');
});

const linkTaskFileToCertificate = asyncHandler(async (req, res) => {
  const row = await workOrderService.linkTaskFileToCertificate(
    req.tenant.id, req.params.id, req.params.taskId, req.params.fileId, req.body.certificateRequestId
  );
  return ApiResponse.success(res, row, 'Evidence linked to certificate request');
});

module.exports = {
  getAll, getById, create, update, updateTaskStatus, updateTaskNotes, updateTaskAssignment, updateTaskExpenses, remove,
  getTaskPickupNote, saveTaskPickupNote,
  listTaskFiles, uploadTaskFiles, deleteTaskFile, linkTaskFileToCertificate,
};
