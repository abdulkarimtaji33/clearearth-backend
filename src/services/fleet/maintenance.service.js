/** Maintenance: service plans (due by km or months), service records, workshop downtime and handing the cost to Accounts. */
const fs = require('fs');
const config = require('../../config');
const ApiError = require('../../utils/apiError');
const {
  db, Op, clean, num, round2, isoDate, today, logEvent, uploadUrl,
} = require('./common');
const intel = require('./intel');
const cost = require('./cost.service');
const trips = require('./trip.service');

const STATUSES = ['scheduled', 'in_progress', 'completed', 'cancelled'];
const vehicleBrief = ['id', 'code', 'plate_number', 'plate_source', 'plate_code', 'make', 'model', 'status', 'odometer'];

const wipe = (file) => { if (file) fs.promises.unlink(file.path).catch(() => {}); };
const bad = (file, message) => { wipe(file); throw ApiError.badRequest(message); };

/* ───────────── Plans ───────────── */

const planFields = (b) => ({
  name: clean(b.name, 120),
  every_km: b.everyKm === undefined ? undefined : (num(b.everyKm) ? Math.round(num(b.everyKm)) : null),
  every_months: b.everyMonths === undefined ? undefined : (num(b.everyMonths) ? Math.round(num(b.everyMonths)) : null),
  last_done_date: b.lastDoneDate === undefined ? undefined : isoDate(b.lastDoneDate),
  last_done_km: b.lastDoneKm === undefined ? undefined : num(b.lastDoneKm),
});

const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

const vehiclePlans = async (tenantId, vehicleId) => {
  const v = (await db.Vehicle.findOne({ where: { id: vehicleId, tenant_id: tenantId } }))?.get({ plain: true });
  if (!v) throw ApiError.notFound('Vehicle not found');
  const ctx = await intel.loadContext(tenantId, [v]);
  return ctx.plans.get(vehicleId) || [];
};

const createPlan = async (tenantId, vehicleId, b, userId) => {
  const v = await db.Vehicle.findOne({ where: { id: vehicleId, tenant_id: tenantId } });
  if (!v) throw ApiError.notFound('Vehicle not found');
  const d = planFields(b);
  if (!d.name) throw ApiError.badRequest('Name the service (for example Oil change)');
  if (!d.every_km && !d.every_months) throw ApiError.badRequest('Enter how often it is due: every number of km, every number of months, or both');
  // A new plan starts counting from the last record given, or from now.
  const patch = { ...compact(d), last_done_date: d.last_done_date || today(), last_done_km: d.last_done_km ?? Number(v.odometer) };
  await db.VehicleServicePlan.create({ ...patch, tenant_id: tenantId, vehicle_id: vehicleId, is_active: true });
  await logEvent(tenantId, vehicleId, 'service', `Service plan added: ${d.name}`, userId);
  return vehiclePlans(tenantId, vehicleId);
};

const updatePlan = async (tenantId, vehicleId, planId, b, userId) => {
  const plan = await db.VehicleServicePlan.findOne({ where: { id: planId, vehicle_id: vehicleId, tenant_id: tenantId } });
  if (!plan) throw ApiError.notFound('Service plan not found');
  const d = compact(planFields(b));
  if (d.name === null) throw ApiError.badRequest('Name the service');
  if (b.isActive !== undefined) d.is_active = b.isActive === true || b.isActive === 'true';
  await plan.update(d);
  await logEvent(tenantId, vehicleId, 'service', `Service plan updated: ${plan.name}`, userId);
  return vehiclePlans(tenantId, vehicleId);
};

const removePlan = async (tenantId, vehicleId, planId, userId) => {
  const plan = await db.VehicleServicePlan.findOne({ where: { id: planId, vehicle_id: vehicleId, tenant_id: tenantId } });
  if (!plan) throw ApiError.notFound('Service plan not found');
  await db.VehicleServiceRecord.update({ plan_id: null }, { where: { plan_id: planId } });
  await plan.destroy();
  await logEvent(tenantId, vehicleId, 'service', `Service plan removed: ${plan.name}`, userId);
  return vehiclePlans(tenantId, vehicleId);
};

/** Every plan that is overdue or due soon across the fleet, worst first, plus workshop visits already booked. */
const upcoming = async (tenantId) => {
  const vehicles = (await db.Vehicle.findAll({ where: { tenant_id: tenantId, status: { [Op.ne]: 'retired' } } })).map((v) => v.get({ plain: true }));
  const ctx = await intel.loadContext(tenantId, vehicles);
  const due = [];
  vehicles.forEach((v) => (ctx.plans.get(v.id) || []).forEach((p) => {
    if (p.status === 'overdue' || p.status === 'soon') due.push({ ...p, vehicle: { id: v.id, code: v.code, plate_number: v.plate_number, plate_source: v.plate_source, plate_code: v.plate_code, make: v.make, model: v.model, odometer: v.odometer } });
  }));
  due.sort((a, b) => (a.status === b.status ? String(a.estimatedDate || '9999').localeCompare(String(b.estimatedDate || '9999')) : a.status === 'overdue' ? -1 : 1));
  const booked = await db.VehicleServiceRecord.findAll({ where: { tenant_id: tenantId, status: { [Op.in]: ['scheduled', 'in_progress'] } }, include: [{ model: db.Vehicle, as: 'vehicle', attributes: vehicleBrief }], order: [['service_date', 'ASC']] });
  return { due, booked: booked.map((b) => b.get({ plain: true })) };
};

/* ───────────── Records ───────────── */

const recordInclude = [
  { model: db.Vehicle, as: 'vehicle', attributes: vehicleBrief },
  { model: db.VehicleServicePlan, as: 'plan', attributes: ['id', 'name'], required: false },
  { model: db.Supplier, as: 'supplier', attributes: ['id', 'supplier_name'], required: false },
];

const list = async (tenantId, f = {}) => {
  const where = { tenant_id: tenantId };
  if (f.vehicleId) where.vehicle_id = Number(f.vehicleId);
  if (STATUSES.includes(f.status)) where.status = f.status;
  if (f.type) where.service_type = f.type;
  if (f.accountsStatus) where.accounts_status = f.accountsStatus;
  const from = isoDate(f.from);
  const to = isoDate(f.to);
  if (from || to) where.service_date = { ...(from ? { [Op.gte]: from } : {}), ...(to ? { [Op.lte]: to } : {}) };
  const { count, rows } = await db.VehicleServiceRecord.findAndCountAll({ where, include: recordInclude, order: [['service_date', 'DESC'], ['id', 'DESC']], offset: f.offset, limit: f.limit, distinct: true });
  const sums = await db.VehicleServiceRecord.findAll({ where: { ...where, status: { [Op.ne]: 'cancelled' } }, attributes: [[db.sequelize.fn('SUM', db.sequelize.col('total_amount')), 'spend'], [db.sequelize.fn('SUM', db.sequelize.literal("CASE WHEN downtime_start IS NOT NULL AND downtime_end IS NOT NULL THEN TIMESTAMPDIFF(HOUR, downtime_start, downtime_end) ELSE 0 END")), 'downtimeHours']], raw: true });
  return { records: rows.map((r) => r.get({ plain: true })), total: count, summary: { spend: Number(sums[0]?.spend) || 0, downtimeHours: Number(sums[0]?.downtimeHours) || 0 } };
};

const getById = async (tenantId, id) => {
  const r = await db.VehicleServiceRecord.findOne({ where: { id, tenant_id: tenantId }, include: recordInclude });
  if (!r) throw ApiError.notFound('Service record not found');
  return r.get({ plain: true });
};

const recordFields = (b) => {
  const parts = round2(num(b.partsCost) ?? 0);
  const labour = round2(num(b.labourCost) ?? 0);
  const vat = round2(num(b.vatAmount) ?? 0);
  return {
    service_type: clean(b.serviceType, 60), workshop: clean(b.workshop, 150), supplier_id: b.supplierId ? Number(b.supplierId) : null,
    service_date: isoDate(b.serviceDate), odometer: num(b.odometer), description: clean(b.description, 5000),
    plan_id: b.planId ? Number(b.planId) : null, parts_cost: parts, labour_cost: labour, vat_amount: vat, total_amount: round2(parts + labour + vat),
  };
};

/** The vehicle goes back to Available once nothing keeps it in the workshop or on the road. */
const releaseVehicle = async (tenantId, vehicleId, t) => {
  const v = await db.Vehicle.findOne({ where: { id: vehicleId, tenant_id: tenantId }, transaction: t });
  if (!v || ['retired', 'out_of_service'].includes(v.status)) return;
  const open = await db.VehicleServiceRecord.count({ where: { tenant_id: tenantId, vehicle_id: vehicleId, status: 'in_progress' }, transaction: t });
  if (open) return;
  const running = await db.VehicleTrip.count({ where: { tenant_id: tenantId, vehicle_id: vehicleId, status: 'in_progress' }, transaction: t });
  const next = running ? 'on_trip' : 'available';
  if (v.status !== next) await v.update({ status: next }, { transaction: t });
};

const enterWorkshop = async (tenantId, vehicleId, t) => {
  const v = await db.Vehicle.findOne({ where: { id: vehicleId, tenant_id: tenantId }, transaction: t });
  if (v.status === 'on_trip') throw ApiError.conflict(`${v.code} is on a trip. Complete the trip before sending it to the workshop.`);
  if (v.status === 'retired') throw ApiError.conflict(`${v.code} is retired`);
  if (v.status !== 'out_of_service') await v.update({ status: 'in_service' }, { transaction: t });
};

/** Completing: closes the downtime, updates the plan it belongs to and the odometer, and sends the cost to Accounts. */
const finish = async (tenantId, row, userId, t) => {
  const when = new Date();
  await row.update({
    status: 'completed', downtime_end: row.downtime_start ? when : null,
    accounts_status: Number(row.total_amount) > 0 ? 'pending' : 'none',
  }, { transaction: t });
  await trips.bumpOdometer(row.vehicle_id, row.odometer == null ? null : Number(row.odometer), t);
  if (row.plan_id) {
    await db.VehicleServicePlan.update({ last_done_date: row.service_date, last_done_km: row.odometer }, { where: { id: row.plan_id, vehicle_id: row.vehicle_id }, transaction: t });
  }
  await releaseVehicle(tenantId, row.vehicle_id, t);
  await logEvent(tenantId, row.vehicle_id, 'service', `Service completed: ${row.service_type}${row.workshop ? ` at ${row.workshop}` : ''}`, userId, t);
};

const create = async (tenantId, b, file, userId) => {
  const vehicle = b.vehicleId ? await db.Vehicle.findOne({ where: { id: Number(b.vehicleId), tenant_id: tenantId } }) : null;
  if (!vehicle) bad(file, 'Choose a vehicle');
  const d = recordFields(b);
  if (!d.service_type) bad(file, 'Choose the type of service');
  if (!d.service_date) bad(file, 'Enter the date');
  const status = STATUSES.includes(b.status) && b.status !== 'cancelled' ? b.status : 'scheduled';
  if (status === 'completed' && d.service_date > today()) bad(file, 'A completed service cannot have a future date');
  if (d.plan_id && !(await db.VehicleServicePlan.findOne({ where: { id: d.plan_id, vehicle_id: vehicle.id } }))) bad(file, 'That service plan does not belong to this vehicle');
  let row;
  try {
    await db.sequelize.transaction(async (t) => {
      row = await db.VehicleServiceRecord.create({
        ...d, tenant_id: tenantId, vehicle_id: vehicle.id, status, accounts_status: 'draft', created_by: userId,
        invoice_url: file ? uploadUrl(config, file) : null, invoice_name: file ? String(file.originalname).slice(0, 255) : null,
        downtime_start: status === 'in_progress' ? new Date() : null,
      }, { transaction: t });
      await logEvent(tenantId, vehicle.id, 'service', `Service ${status === 'completed' ? 'recorded' : status === 'in_progress' ? 'started' : 'scheduled'}: ${d.service_type}`, userId, t);
      if (status === 'in_progress') await enterWorkshop(tenantId, vehicle.id, t);
      if (status === 'completed') await finish(tenantId, row, userId, t);
    });
  } catch (e) { wipe(file); throw e; }
  if (row.accounts_status === 'pending') await cost.notifyAccounts(tenantId, 'service', row, vehicle.get({ plain: true }), userId);
  return getById(tenantId, row.id);
};

const update = async (tenantId, id, b, file, userId) => {
  const row = await db.VehicleServiceRecord.findOne({ where: { id, tenant_id: tenantId } });
  if (!row) bad(file, 'Service record not found');
  try { cost.assertEditable(row); } catch (e) { wipe(file); throw e; }
  if (row.status === 'cancelled') bad(file, 'A cancelled service cannot be edited');
  const merged = { serviceType: row.service_type, workshop: row.workshop, supplierId: row.supplier_id, serviceDate: row.service_date, odometer: row.odometer, description: row.description, planId: row.plan_id, partsCost: row.parts_cost, labourCost: row.labour_cost, vatAmount: row.vat_amount, ...b };
  const d = recordFields(merged);
  if (!d.service_type || !d.service_date) bad(file, 'Type and date are required');
  const patch = { ...d };
  if (file) { cost.unlink(row.invoice_url); patch.invoice_url = uploadUrl(config, file); patch.invoice_name = String(file.originalname).slice(0, 255); }
  const wasRejected = row.accounts_status === 'rejected';
  await db.sequelize.transaction(async (t) => {
    await row.update(patch, { transaction: t });
    if (row.status === 'completed') {
      await trips.bumpOdometer(row.vehicle_id, d.odometer, t);
      if (row.accounts_status === 'none' && Number(row.total_amount) > 0) await row.update({ accounts_status: 'pending' }, { transaction: t });
      if (row.accounts_status === 'pending' && Number(row.total_amount) <= 0) await row.update({ accounts_status: 'none' }, { transaction: t });
    }
    await logEvent(tenantId, row.vehicle_id, 'service', `Service updated: ${d.service_type}`, userId, t);
  });
  if (wasRejected) await cost.afterEdit(tenantId, 'service', row, userId);
  return getById(tenantId, id);
};

const start = async (tenantId, id, userId) => {
  const row = await db.VehicleServiceRecord.findOne({ where: { id, tenant_id: tenantId } });
  if (!row) throw ApiError.notFound('Service record not found');
  if (row.status !== 'scheduled') throw ApiError.conflict('Only a scheduled service can be started');
  await db.sequelize.transaction(async (t) => {
    await enterWorkshop(tenantId, row.vehicle_id, t);
    await row.update({ status: 'in_progress', downtime_start: new Date() }, { transaction: t });
    await logEvent(tenantId, row.vehicle_id, 'service', `Vehicle sent to the workshop: ${row.service_type}`, userId, t);
  });
  return getById(tenantId, id);
};

const complete = async (tenantId, id, b, file, userId) => {
  const row = await db.VehicleServiceRecord.findOne({ where: { id, tenant_id: tenantId } });
  if (!row) bad(file, 'Service record not found');
  if (!['scheduled', 'in_progress'].includes(row.status)) bad(file, 'This service is already closed');
  const merged = { serviceType: row.service_type, workshop: row.workshop, supplierId: row.supplier_id, serviceDate: row.service_date, odometer: row.odometer, description: row.description, planId: row.plan_id, partsCost: row.parts_cost, labourCost: row.labour_cost, vatAmount: row.vat_amount, ...b };
  const d = recordFields(merged);
  if (d.odometer == null) bad(file, 'Enter the odometer reading at the time of the service');
  if (d.odometer < Number((await db.Vehicle.findByPk(row.vehicle_id)).odometer) - 0.001 && !(b.confirmOdometer === true || b.confirmOdometer === 'true')) bad(file, 'The odometer is lower than the vehicle\'s last reading. Check it.');
  const patch = { ...d };
  if (file) { cost.unlink(row.invoice_url); patch.invoice_url = uploadUrl(config, file); patch.invoice_name = String(file.originalname).slice(0, 255); }
  try {
    await db.sequelize.transaction(async (t) => {
      await row.update(patch, { transaction: t });
      await finish(tenantId, row, userId, t);
    });
  } catch (e) { wipe(file); throw e; }
  if (row.accounts_status === 'pending') await cost.notifyAccounts(tenantId, 'service', row, await db.Vehicle.findOne({ where: { id: row.vehicle_id }, attributes: vehicleBrief, raw: true }), userId);
  return getById(tenantId, id);
};

const cancel = async (tenantId, id, reason, userId) => {
  const row = await db.VehicleServiceRecord.findOne({ where: { id, tenant_id: tenantId } });
  if (!row) throw ApiError.notFound('Service record not found');
  if (!['scheduled', 'in_progress'].includes(row.status)) throw ApiError.conflict('Only a scheduled or running service can be cancelled');
  await db.sequelize.transaction(async (t) => {
    await row.update({ status: 'cancelled', downtime_end: row.downtime_start ? new Date() : null, accounts_status: 'draft', description: [row.description, reason ? `Cancelled: ${String(reason).slice(0, 300)}` : null].filter(Boolean).join('\n') }, { transaction: t });
    await releaseVehicle(tenantId, row.vehicle_id, t);
    await logEvent(tenantId, row.vehicle_id, 'service', `Service cancelled: ${row.service_type}`, userId, t);
  });
  return getById(tenantId, id);
};

const remove = async (tenantId, id, userId) => {
  const row = await db.VehicleServiceRecord.findOne({ where: { id, tenant_id: tenantId } });
  if (!row) throw ApiError.notFound('Service record not found');
  cost.assertEditable(row);
  if (row.status === 'in_progress') throw ApiError.conflict('Complete or cancel a service in progress instead of deleting it');
  await row.destroy();
  cost.unlink(row.invoice_url);
  await logEvent(tenantId, row.vehicle_id, 'service', `Service record deleted: ${row.service_type}`, userId);
  return { deleted: true };
};

module.exports = { STATUSES, vehiclePlans, createPlan, updatePlan, removePlan, upcoming, list, getById, create, update, start, complete, cancel, remove };
