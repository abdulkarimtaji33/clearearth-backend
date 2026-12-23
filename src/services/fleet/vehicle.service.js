/** Vehicles: register, papers, default driver history, status and profile. */
const fs = require('fs');
const path = require('path');
const config = require('../../config');
const ApiError = require('../../utils/apiError');
const {
  db, Op, clean, num, isoDate, today, daysUntil, logEvent, userAttrs, uploadUrl,
} = require('./common');
const intel = require('./intel');
const lookup = require('./lookup.service');

const STATUSES = { available: 'Available', on_trip: 'On trip', in_service: 'In service', out_of_service: 'Out of service', retired: 'Retired' };
const MANUAL_STATUSES = ['available', 'out_of_service', 'retired'];
const OWNERSHIP = ['owned', 'leased', 'rented'];

const fields = (b) => {
  const o = {};
  const s = (k, col, max) => { if (b[k] !== undefined) o[col] = clean(b[k], max); };
  const n = (k, col) => { if (b[k] !== undefined) o[col] = num(b[k]); };
  s('plateNumber', 'plate_number', 30); s('plateSource', 'plate_source', 40); s('plateCode', 'plate_code', 10);
  s('make', 'make', 100); s('model', 'model', 100); s('color', 'color', 40); s('vin', 'vin', 60); s('engineNo', 'engine_no', 60);
  s('vehicleType', 'vehicle_type', 60); s('fuelType', 'fuel_type', 40); s('lessor', 'lessor', 150); s('notes', 'notes', 5000);
  n('year', 'year'); n('capacityKg', 'capacity_kg'); n('capacityCbm', 'capacity_cbm'); n('tankLitres', 'tank_litres');
  n('purchasePrice', 'purchase_price'); n('baseFacilityId', 'base_facility_id'); n('defaultDriverId', 'default_driver_id');
  if (b.ownership !== undefined) o.ownership = OWNERSHIP.includes(b.ownership) ? b.ownership : 'owned';
  if (b.leaseEnd !== undefined) o.lease_end = isoDate(b.leaseEnd);
  if (b.purchaseDate !== undefined) o.purchase_date = isoDate(b.purchaseDate);
  if (b.odometer !== undefined) o.odometer = num(b.odometer) ?? 0;
  return o;
};

const plateKey = (v) => [v.plate_source, v.plate_code, v.plate_number].map((x) => String(x || '').replace(/\s+/g, '').toUpperCase()).join('|');

const assertPlateFree = async (tenantId, data, exceptId) => {
  const rows = await db.Vehicle.findAll({ where: { tenant_id: tenantId, ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}) }, attributes: ['id', 'code', 'plate_number', 'plate_source', 'plate_code'], raw: true });
  const dup = rows.find((r) => plateKey(r) === plateKey(data));
  if (dup) throw ApiError.conflict(`Plate ${data.plate_number} is already registered as ${dup.code}`);
};

const nextCode = async (tenantId, transaction) => {
  const rows = await db.Vehicle.findAll({ where: { tenant_id: tenantId }, attributes: ['code'], raw: true, transaction });
  const max = rows.reduce((m, r) => Math.max(m, parseInt(String(r.code).replace(/\D/g, ''), 10) || 0), 0);
  return `VEH-${String(max + 1).padStart(4, '0')}`;
};

const assertDriver = async (tenantId, userId) => {
  if (userId == null) return;
  const u = await db.User.findOne({ where: { id: userId, tenant_id: tenantId }, attributes: ['id'] });
  if (!u) throw ApiError.badRequest('Choose a driver from the list');
};

const baseInclude = [
  { model: db.StorageFacility, as: 'base', attributes: ['id', 'name'], required: false },
  { model: db.User, as: 'defaultDriver', attributes: userAttrs, required: false },
];

/** What the list and profile show about papers and service for one vehicle. */
const decorate = (v, ctx) => {
  const docs = ctx.docs.get(v.id) || [];
  const plans = ctx.plans.get(v.id) || [];
  const health = intel.vehicleHealth(v, ctx);
  const worst = docs.some((d) => d.state === 'expired') ? 'expired' : docs.some((d) => d.state === 'soon') ? 'soon' : docs.length ? 'ok' : 'none';
  const nextPlan = [...plans].filter((p) => p.status !== 'unscheduled').sort((a, b) => (a.estimatedDate || '9999').localeCompare(b.estimatedDate || '9999'))[0] || null;
  return { ...v, papers: worst, health, nextService: nextPlan ? { name: nextPlan.name, status: nextPlan.status, estimatedDate: nextPlan.estimatedDate, kmRemaining: nextPlan.kmRemaining } : null };
};

const list = async (tenantId, f = {}) => {
  const where = { tenant_id: tenantId };
  if (STATUSES[f.status]) where.status = f.status;
  if (f.type) where.vehicle_type = f.type;
  if (f.baseId) where.base_facility_id = Number(f.baseId);
  if (f.driverId) where.default_driver_id = Number(f.driverId);
  const term = String(f.search || '').trim();
  if (term) {
    const s = `%${term}%`;
    where[Op.or] = ['code', 'plate_number', 'make', 'model', 'vin', 'vehicle_type'].map((c) => ({ [c]: { [Op.like]: s } }));
  }
  const rows = (await db.Vehicle.findAll({ where, include: baseInclude, order: [['code', 'ASC']] })).map((r) => r.get({ plain: true }));
  const ctx = await intel.loadContext(tenantId, rows);
  const trips = await db.VehicleTrip.findAll({ where: { tenant_id: tenantId, status: 'in_progress', vehicle_id: rows.map((r) => r.id) }, include: [{ model: db.User, as: 'driver', attributes: userAttrs, required: false }], raw: false });
  const tripBy = new Map(trips.map((t) => [t.vehicle_id, t.get({ plain: true })]));
  let out = rows.map((r) => ({ ...decorate(r, ctx), currentTrip: tripBy.get(r.id) || null }));
  if (['expired', 'soon', 'ok', 'none'].includes(f.papers)) out = out.filter((v) => v.papers === f.papers);
  if (['good', 'attention', 'critical'].includes(f.health)) out = out.filter((v) => v.health.level === f.health);
  const all = await db.Vehicle.findAll({ where: { tenant_id: tenantId }, attributes: ['status'], raw: true });
  const byStatus = Object.fromEntries(Object.keys(STATUSES).map((k) => [k, 0]));
  all.forEach((a) => { byStatus[a.status] = (byStatus[a.status] || 0) + 1; });
  return { vehicles: out, total: out.length, summary: { byStatus, all: all.length } };
};

const findOwn = async (tenantId, id, options = {}) => {
  const v = await db.Vehicle.findOne({ where: { id, tenant_id: tenantId }, ...options });
  if (!v) throw ApiError.notFound('Vehicle not found');
  return v;
};

const getById = async (tenantId, id) => {
  const v = (await findOwn(tenantId, id, { include: baseInclude })).get({ plain: true });
  const ctx = await intel.loadContext(tenantId, [v]);
  const base = decorate(v, ctx);
  const [allDocs, assignments, events, activeTrip, openService] = await Promise.all([
    db.VehicleDocument.findAll({ where: { tenant_id: tenantId, vehicle_id: id }, order: [['expiry_date', 'DESC'], ['id', 'DESC']], raw: true }),
    db.VehicleDriverAssignment.findAll({ where: { tenant_id: tenantId, vehicle_id: id }, include: [{ model: db.User, as: 'driver', attributes: userAttrs }], order: [['from_date', 'DESC'], ['id', 'DESC']], limit: 30 }),
    db.VehicleEvent.findAll({ where: { tenant_id: tenantId, vehicle_id: id }, include: [{ model: db.User, as: 'user', attributes: ['id', 'first_name', 'last_name'], required: false }], order: [['id', 'DESC']], limit: 100 }),
    db.VehicleTrip.findOne({ where: { tenant_id: tenantId, vehicle_id: id, status: 'in_progress' }, include: [{ model: db.User, as: 'driver', attributes: userAttrs, required: false }] }),
    db.VehicleServiceRecord.findOne({ where: { tenant_id: tenantId, vehicle_id: id, status: 'in_progress' } }),
  ]);
  const typeName = ctx.docTypes;
  const fa = ctx.fuel.get(id);
  return {
    ...base,
    plans: ctx.plans.get(id) || [],
    documents: allDocs.map((d) => ({ ...d, typeName: typeName.get(d.doc_type) || d.doc_type, ...intel.docState(d) })),
    currentDocuments: ctx.docs.get(id) || [],
    assignments: assignments.map((a) => a.get({ plain: true })),
    events: events.map((e) => e.get({ plain: true })),
    currentTrip: activeTrip ? activeTrip.get({ plain: true }) : null,
    openService: openService ? openService.get({ plain: true }) : null,
    fuelSummary: { avgKmPerL: fa?.avgKmPerL ?? null, avgKmPerL90: fa?.avgKmPerL90 ?? null },
  };
};

const create = async (tenantId, body, userId) => {
  const data = fields(body);
  if (!data.plate_number) throw ApiError.badRequest('Enter the plate number');
  if (data.year && (data.year < 1980 || data.year > new Date().getFullYear() + 1)) throw ApiError.badRequest('Enter a valid year');
  await assertPlateFree(tenantId, data);
  await assertDriver(tenantId, data.default_driver_id);
  let created;
  await db.sequelize.transaction(async (t) => {
    created = await db.Vehicle.create({ ...data, tenant_id: tenantId, code: await nextCode(tenantId, t), status: 'available', created_by: userId, updated_by: userId }, { transaction: t });
    if (created.default_driver_id) await db.VehicleDriverAssignment.create({ tenant_id: tenantId, vehicle_id: created.id, driver_id: created.default_driver_id, from_date: today(), created_by: userId }, { transaction: t });
    await logEvent(tenantId, created.id, 'created', `Vehicle ${created.code} (${created.plate_number}) added`, userId, t);
  });
  await lookup.ensureDefaults(tenantId);
  return getById(tenantId, created.id);
};

const update = async (tenantId, id, body, userId) => {
  const v = await findOwn(tenantId, id);
  const data = fields(body);
  if (data.plate_number === null) throw ApiError.badRequest('Enter the plate number');
  if (data.plate_number !== undefined || data.plate_source !== undefined || data.plate_code !== undefined) await assertPlateFree(tenantId, { ...v.get({ plain: true }), ...data }, id);
  if (data.odometer !== undefined && data.odometer < Number(v.odometer)) throw ApiError.badRequest(`The odometer cannot go below the last reading (${Number(v.odometer)} km)`);
  const driverChanged = data.default_driver_id !== undefined && data.default_driver_id !== v.default_driver_id;
  if (driverChanged) await assertDriver(tenantId, data.default_driver_id);
  await db.sequelize.transaction(async (t) => {
    await v.update({ ...data, updated_by: userId }, { transaction: t });
    if (driverChanged) {
      await db.VehicleDriverAssignment.update({ to_date: today() }, { where: { vehicle_id: id, to_date: null }, transaction: t });
      if (data.default_driver_id) await db.VehicleDriverAssignment.create({ tenant_id: tenantId, vehicle_id: id, driver_id: data.default_driver_id, from_date: today(), created_by: userId }, { transaction: t });
      await logEvent(tenantId, id, 'driver', data.default_driver_id ? 'Default driver changed' : 'Default driver removed', userId, t);
    }
    await logEvent(tenantId, id, 'updated', 'Vehicle details updated', userId, t);
  });
  return getById(tenantId, id);
};

const setStatus = async (tenantId, id, status, note, userId) => {
  if (!MANUAL_STATUSES.includes(status)) throw ApiError.badRequest('Choose Available, Out of service or Retired. On trip and In service are set automatically.');
  const v = await findOwn(tenantId, id);
  if (v.status === status) return getById(tenantId, id);
  const open = await db.VehicleTrip.count({ where: { tenant_id: tenantId, vehicle_id: id, status: 'in_progress' } });
  if (open && status !== 'available') throw ApiError.conflict('This vehicle is on a trip. Complete or cancel the trip first.');
  const svc = await db.VehicleServiceRecord.count({ where: { tenant_id: tenantId, vehicle_id: id, status: 'in_progress' } });
  if (svc && status === 'available') throw ApiError.conflict('This vehicle has a service in progress. Complete the service first.');
  if (status === 'retired') {
    const planned = await db.VehicleTrip.count({ where: { tenant_id: tenantId, vehicle_id: id, status: 'planned' } });
    if (planned) throw ApiError.conflict('This vehicle still has planned trips. Move or cancel them first.');
  }
  await v.update({ status, updated_by: userId });
  await logEvent(tenantId, id, 'status', `Status: ${STATUSES[status]}${note ? ` — ${String(note).slice(0, 300)}` : ''}`, userId);
  return getById(tenantId, id);
};

const remove = async (tenantId, id, userId) => {
  const v = await findOwn(tenantId, id);
  const used = (await Promise.all([db.VehicleTrip, db.VehicleFuelLog, db.VehicleServiceRecord, db.VehicleOtherCost].map((M) => M.count({ where: { tenant_id: tenantId, vehicle_id: id } })))).reduce((a, b) => a + b, 0);
  if (used) throw ApiError.conflict('This vehicle has trips or costs on record, so it cannot be deleted. Set it to Retired instead.');
  await db.sequelize.transaction(async (t) => {
    await db.VehicleDocument.destroy({ where: { vehicle_id: id }, transaction: t });
    await db.VehicleServicePlan.destroy({ where: { vehicle_id: id }, transaction: t });
    await db.VehicleDriverAssignment.destroy({ where: { vehicle_id: id }, transaction: t });
    await db.VehicleEvent.destroy({ where: { vehicle_id: id }, transaction: t });
    await v.destroy({ transaction: t });
  });
  return { deleted: true, code: v.code, by: userId };
};

const setPhoto = async (tenantId, id, file, userId) => {
  const v = await findOwn(tenantId, id);
  if (!file) throw ApiError.badRequest('Choose a photo');
  if (!String(file.mimetype).startsWith('image/')) { fs.promises.unlink(file.path).catch(() => {}); throw ApiError.badRequest('Only photos (JPG, PNG, WEBP, AVIF or GIF) can be used here.'); }
  const old = v.photo_url;
  await v.update({ photo_url: uploadUrl(config, file), updated_by: userId });
  if (old) fs.promises.unlink(path.join(config.upload.path, old.replace(/^\/?uploads\//, ''))).catch(() => {});
  await logEvent(tenantId, id, 'photo', 'Photo changed', userId);
  return getById(tenantId, id);
};

/** Short pick-list for forms: every vehicle that can still be used. */
const options = async (tenantId) => {
  const rows = await db.Vehicle.findAll({ where: { tenant_id: tenantId, status: { [Op.ne]: 'retired' } }, attributes: ['id', 'code', 'plate_number', 'plate_source', 'plate_code', 'make', 'model', 'vehicle_type', 'status', 'capacity_kg', 'default_driver_id', 'odometer'], order: [['code', 'ASC']], raw: true });
  return rows;
};

/* ───────────────────────── Papers ───────────────────────── */

const docFields = (b) => ({
  doc_type: clean(b.docType, 60),
  doc_number: clean(b.docNumber, 100),
  issuer: clean(b.issuer, 150),
  issue_date: isoDate(b.issueDate),
  expiry_date: isoDate(b.expiryDate),
  remind_days: Math.max(0, Math.min(365, Math.round(num(b.remindDays) ?? 30))),
  notes: clean(b.notes, 2000),
});

const addDocument = async (tenantId, vehicleId, body, file, userId) => {
  await findOwn(tenantId, vehicleId);
  const d = docFields(body);
  if (!d.doc_type) { if (file) fs.promises.unlink(file.path).catch(() => {}); throw ApiError.badRequest('Choose the type of paper'); }
  if (d.issue_date && d.expiry_date && d.expiry_date < d.issue_date) { if (file) fs.promises.unlink(file.path).catch(() => {}); throw ApiError.badRequest('The expiry date is before the issue date'); }
  await db.VehicleDocument.create({
    ...d, tenant_id: tenantId, vehicle_id: vehicleId, created_by: userId,
    file_url: file ? uploadUrl(config, file) : null, file_name: file ? String(file.originalname).slice(0, 255) : null,
  });
  await logEvent(tenantId, vehicleId, 'document', `Paper added: ${d.doc_type}${d.expiry_date ? ` (expires ${d.expiry_date})` : ''}`, userId);
  return getById(tenantId, vehicleId);
};

const updateDocument = async (tenantId, vehicleId, docId, body, file, userId) => {
  const doc = await db.VehicleDocument.findOne({ where: { id: docId, vehicle_id: vehicleId, tenant_id: tenantId } });
  if (!doc) { if (file) fs.promises.unlink(file.path).catch(() => {}); throw ApiError.notFound('Paper not found'); }
  const d = docFields({ ...doc.get({ plain: true }), docType: doc.doc_type, docNumber: doc.doc_number, issueDate: doc.issue_date, expiryDate: doc.expiry_date, remindDays: doc.remind_days, ...body });
  const patch = { ...d };
  if (file) {
    const old = doc.file_url;
    patch.file_url = uploadUrl(config, file);
    patch.file_name = String(file.originalname).slice(0, 255);
    if (old) fs.promises.unlink(path.join(config.upload.path, old.replace(/^\/?uploads\//, ''))).catch(() => {});
  }
  await doc.update(patch);
  await logEvent(tenantId, vehicleId, 'document', `Paper updated: ${d.doc_type}`, userId);
  return getById(tenantId, vehicleId);
};

const removeDocument = async (tenantId, vehicleId, docId, userId) => {
  const doc = await db.VehicleDocument.findOne({ where: { id: docId, vehicle_id: vehicleId, tenant_id: tenantId } });
  if (!doc) throw ApiError.notFound('Paper not found');
  await doc.destroy();
  if (doc.file_url) fs.promises.unlink(path.join(config.upload.path, doc.file_url.replace(/^\/?uploads\//, ''))).catch(() => {});
  await logEvent(tenantId, vehicleId, 'document', `Paper removed: ${doc.doc_type}`, userId);
  return getById(tenantId, vehicleId);
};

module.exports = {
  STATUSES, daysUntil, list, getById, create, update, setStatus, remove, setPhoto, options,
  addDocument, updateDocument, removeDocument, findOwn,
};
