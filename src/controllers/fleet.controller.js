const ApiResponse = require('../utils/apiResponse');
const { asyncHandler } = require('../middlewares/errorHandler');
const { getPaginationParams } = require('../utils/helpers');
const vehicles = require('../services/fleet/vehicle.service');
const trips = require('../services/fleet/trip.service');
const fuel = require('../services/fleet/fuel.service');
const maintenance = require('../services/fleet/maintenance.service');
const costs = require('../services/fleet/cost.service');
const drivers = require('../services/fleet/driver.service');
const insights = require('../services/fleet/insights.service');
const lookup = require('../services/fleet/lookup.service');
const { db } = require('../services/fleet/common');

const access = (req) => req.access || req.user?.access;
const showMoney = (req) => !access(req)?.hidesField?.('financials');
const MONEY_KEYS = new Set(['purchase_price', 'price_per_litre', 'net_amount', 'vat_amount', 'total_amount', 'parts_cost', 'labour_cost', 'amount', 'vat', 'spend', 'cost', 'costPerKm', 'totals']);

/** Roles that cannot see prices (Roles > Field visibility) get the same data without any money values. */
const clean = (req, payload) => {
  if (showMoney(req)) return payload;
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object' && !(v instanceof Date)) return Object.fromEntries(Object.entries(v).filter(([k]) => !MONEY_KEYS.has(k)).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(payload);
};

const ok = (req, res, data, message) => ApiResponse.success(res, clean(req, data), message);
const created = (req, res, data, message) => ApiResponse.created(res, clean(req, data), message);
const page = (req) => getPaginationParams(req.query.page, req.query.pageSize);
const tid = (req) => req.tenant.id;
const uid = (req) => req.user.id;

/* ───── Meta, dashboard ───── */
const meta = asyncHandler(async (req, res) => ok(req, res, {
  lookups: await lookup.all(tid(req)),
  statuses: vehicles.STATUSES,
  showMoney: showMoney(req),
  facilities: (await db.StorageFacility.findAll({ where: { tenant_id: tid(req) }, attributes: ['id', 'name'], order: [['name', 'ASC']], raw: true })),
}));
const dashboard = asyncHandler(async (req, res) => ok(req, res, await insights.dashboard(tid(req), { days: req.query.days, showMoney: showMoney(req) })));
const alerts = asyncHandler(async (req, res) => ok(req, res, await insights.collectAlerts(tid(req))));

/* ───── Vehicles ───── */
const listVehicles = asyncHandler(async (req, res) => ok(req, res, await vehicles.list(tid(req), req.query)));
const vehicleOptions = asyncHandler(async (req, res) => ok(req, res, await vehicles.options(tid(req))));
const getVehicle = asyncHandler(async (req, res) => ok(req, res, await vehicles.getById(tid(req), req.params.id)));
const createVehicle = asyncHandler(async (req, res) => created(req, res, await vehicles.create(tid(req), req.body, uid(req)), 'Vehicle added'));
const updateVehicle = asyncHandler(async (req, res) => ok(req, res, await vehicles.update(tid(req), req.params.id, req.body, uid(req)), 'Vehicle saved'));
const setVehicleStatus = asyncHandler(async (req, res) => ok(req, res, await vehicles.setStatus(tid(req), req.params.id, req.body.status, req.body.note, uid(req)), 'Status changed'));
const deleteVehicle = asyncHandler(async (req, res) => ok(req, res, await vehicles.remove(tid(req), req.params.id, uid(req)), 'Vehicle deleted'));
const vehiclePhoto = asyncHandler(async (req, res) => ok(req, res, await vehicles.setPhoto(tid(req), req.params.id, req.file, uid(req)), 'Photo saved'));
const addDocument = asyncHandler(async (req, res) => ok(req, res, await vehicles.addDocument(tid(req), req.params.id, req.body, req.file, uid(req)), 'Paper added'));
const updateDocument = asyncHandler(async (req, res) => ok(req, res, await vehicles.updateDocument(tid(req), req.params.id, req.params.docId, req.body, req.file, uid(req)), 'Paper saved'));
const removeDocument = asyncHandler(async (req, res) => ok(req, res, await vehicles.removeDocument(tid(req), req.params.id, req.params.docId, uid(req)), 'Paper removed'));
const listPlans = asyncHandler(async (req, res) => ok(req, res, await maintenance.vehiclePlans(tid(req), Number(req.params.id))));
const createPlan = asyncHandler(async (req, res) => created(req, res, await maintenance.createPlan(tid(req), Number(req.params.id), req.body, uid(req)), 'Service plan added'));
const updatePlan = asyncHandler(async (req, res) => ok(req, res, await maintenance.updatePlan(tid(req), Number(req.params.id), req.params.planId, req.body, uid(req)), 'Service plan saved'));
const removePlan = asyncHandler(async (req, res) => ok(req, res, await maintenance.removePlan(tid(req), Number(req.params.id), req.params.planId, uid(req)), 'Service plan removed'));

/* ───── Trips ───── */
const listTrips = asyncHandler(async (req, res) => {
  const p = page(req);
  const r = await trips.list(tid(req), { ...req.query, ...p });
  return ApiResponse.paginated(res, clean(req, r.trips), { page: p.page, pageSize: p.pageSize, totalItems: r.total });
});
const tripBoard = asyncHandler(async (req, res) => ok(req, res, await trips.board(tid(req), req.query)));
const checkTrip = asyncHandler(async (req, res) => ok(req, res, await trips.check(tid(req), req.body)));
const suggestVehicles = asyncHandler(async (req, res) => ok(req, res, await trips.suggest(tid(req), req.body)));
const getTrip = asyncHandler(async (req, res) => ok(req, res, await trips.getById(tid(req), req.params.id)));
const createTrip = asyncHandler(async (req, res) => created(req, res, await trips.create(tid(req), req.body, uid(req)), 'Trip planned'));
const updateTrip = asyncHandler(async (req, res) => ok(req, res, await trips.update(tid(req), req.params.id, req.body, uid(req)), 'Trip saved'));
const startTrip = asyncHandler(async (req, res) => ok(req, res, await trips.start(tid(req), req.params.id, req.body, uid(req)), 'Trip started'));
const completeTrip = asyncHandler(async (req, res) => ok(req, res, await trips.complete(tid(req), req.params.id, req.body, uid(req)), 'Trip completed'));
const cancelTrip = asyncHandler(async (req, res) => ok(req, res, await trips.cancel(tid(req), req.params.id, req.body.reason, uid(req)), 'Trip cancelled'));
const deleteTrip = asyncHandler(async (req, res) => ok(req, res, await trips.remove(tid(req), req.params.id, uid(req)), 'Trip deleted'));

/* ───── Fuel ───── */
const listFuel = asyncHandler(async (req, res) => {
  const p = page(req);
  const r = await fuel.list(tid(req), { ...req.query, ...p });
  return ApiResponse.paginated(res, clean(req, r.logs), { page: p.page, pageSize: p.pageSize, totalItems: r.total, summary: clean(req, r.summary) });
});
const fuelHint = asyncHandler(async (req, res) => ok(req, res, await fuel.hint(tid(req), req.params.vehicleId)));
const createFuel = asyncHandler(async (req, res) => created(req, res, await fuel.create(tid(req), req.body, req.file, uid(req)), 'Fuel recorded'));
const updateFuel = asyncHandler(async (req, res) => ok(req, res, await fuel.update(tid(req), req.params.id, req.body, req.file, uid(req)), 'Fuel record saved'));
const deleteFuel = asyncHandler(async (req, res) => ok(req, res, await fuel.remove(tid(req), req.params.id, uid(req)), 'Fuel record deleted'));

/* ───── Maintenance ───── */
const listService = asyncHandler(async (req, res) => {
  const p = page(req);
  const r = await maintenance.list(tid(req), { ...req.query, ...p });
  return ApiResponse.paginated(res, clean(req, r.records), { page: p.page, pageSize: p.pageSize, totalItems: r.total, summary: clean(req, r.summary) });
});
const upcomingService = asyncHandler(async (req, res) => ok(req, res, await maintenance.upcoming(tid(req))));
const createService = asyncHandler(async (req, res) => created(req, res, await maintenance.create(tid(req), req.body, req.file, uid(req)), 'Service saved'));
const updateService = asyncHandler(async (req, res) => ok(req, res, await maintenance.update(tid(req), req.params.id, req.body, req.file, uid(req)), 'Service saved'));
const startService = asyncHandler(async (req, res) => ok(req, res, await maintenance.start(tid(req), req.params.id, uid(req)), 'Vehicle sent to the workshop'));
const completeService = asyncHandler(async (req, res) => ok(req, res, await maintenance.complete(tid(req), req.params.id, req.body, req.file, uid(req)), 'Service completed'));
const cancelService = asyncHandler(async (req, res) => ok(req, res, await maintenance.cancel(tid(req), req.params.id, req.body.reason, uid(req)), 'Service cancelled'));
const deleteService = asyncHandler(async (req, res) => ok(req, res, await maintenance.remove(tid(req), req.params.id, uid(req)), 'Service deleted'));

/* ───── Costs ───── */
const costQueue = asyncHandler(async (req, res) => {
  const p = page(req);
  const r = await costs.queue(tid(req), { ...req.query, offset: p.offset, limit: p.limit });
  return ApiResponse.paginated(res, clean(req, r.rows), { page: p.page, pageSize: p.pageSize, totalItems: r.total, summary: clean(req, { totals: r.totals, counts: r.counts }) });
});
const approveCost = asyncHandler(async (req, res) => ok(req, res, await costs.approve(tid(req), uid(req), req.params.kind, req.params.id, req.body), 'Approved'));
const rejectCost = asyncHandler(async (req, res) => ok(req, res, await costs.reject(tid(req), uid(req), req.params.kind, req.params.id, req.body.reason), 'Rejected'));
const resubmitCost = asyncHandler(async (req, res) => ok(req, res, await costs.resubmit(tid(req), uid(req), req.params.kind, req.params.id), 'Sent to Accounts'));
const listOther = asyncHandler(async (req, res) => {
  const p = page(req);
  const r = await costs.listOther(tid(req), { ...req.query, ...p });
  return ApiResponse.paginated(res, clean(req, r.costs), { page: p.page, pageSize: p.pageSize, totalItems: r.total });
});
const createOther = asyncHandler(async (req, res) => created(req, res, await costs.createOther(tid(req), req.body, req.file, uid(req)), 'Cost added'));
const updateOther = asyncHandler(async (req, res) => ok(req, res, await costs.updateOther(tid(req), req.params.id, req.body, req.file, uid(req)), 'Cost saved'));
const deleteOther = asyncHandler(async (req, res) => ok(req, res, await costs.removeOther(tid(req), req.params.id, uid(req)), 'Cost deleted'));

/* ───── Drivers ───── */
const listDrivers = asyncHandler(async (req, res) => ok(req, res, await drivers.list(tid(req))));
const getDriver = asyncHandler(async (req, res) => ok(req, res, await drivers.getById(tid(req), req.params.userId)));
const saveDriver = asyncHandler(async (req, res) => ok(req, res, await drivers.upsert(tid(req), req.params.userId, req.body, req.file), 'Driver saved'));

module.exports = {
  meta, dashboard, alerts,
  listVehicles, vehicleOptions, getVehicle, createVehicle, updateVehicle, setVehicleStatus, deleteVehicle, vehiclePhoto,
  addDocument, updateDocument, removeDocument, listPlans, createPlan, updatePlan, removePlan,
  listTrips, tripBoard, checkTrip, suggestVehicles, getTrip, createTrip, updateTrip, startTrip, completeTrip, cancelTrip, deleteTrip,
  listFuel, fuelHint, createFuel, updateFuel, deleteFuel,
  listService, upcomingService, createService, updateService, startService, completeService, cancelService, deleteService,
  costQueue, approveCost, rejectCost, resubmitCost, listOther, createOther, updateOther, deleteOther,
  listDrivers, getDriver, saveDriver,
};
