/** Trips: planning, double-booking and compliance checks, running a trip, smart vehicle suggestions, pickup / outbound links. */
const ApiError = require('../../utils/apiError');
const {
  db, Op, clean, num, isoDate, today, daysUntil, addDays, logEvent, userAttrs, userName,
} = require('./common');
const intel = require('./intel');
const logger = require('../../utils/logger');

const PURPOSES = ['pickup', 'outbound', 'transfer', 'other'];
const ACTIVE = ['planned', 'in_progress'];
const HOUR = 3600000;

const toDate = (v, label) => {
  if (v === undefined || v === null || v === '') return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw ApiError.badRequest(`${label} is not a valid date and time`);
  return d;
};

/** [start, end] in ms for the time a trip occupies the vehicle, or null when it has no time yet. */
const interval = (t) => {
  const s = t.actual_start || t.planned_start;
  if (!s) return null;
  const st = new Date(s).getTime();
  const e = t.actual_end || t.planned_end;
  let en = e ? new Date(e).getTime() : st + (t.status === 'in_progress' ? 12 : 4) * HOUR;
  if (en <= st) en = st + HOUR;
  return [st, en];
};

const overlap = (a, b) => a && b && a[0] < b[1] && b[0] < a[1];

const tripInclude = [
  { model: db.Vehicle, as: 'vehicle', attributes: ['id', 'code', 'plate_number', 'plate_source', 'plate_code', 'make', 'model', 'vehicle_type', 'status', 'odometer'] },
  { model: db.User, as: 'driver', attributes: userAttrs, required: false },
  { model: db.Outbound, as: 'outbound', attributes: ['id', 'outbound_number', 'gatepass_number'], required: false },
];

const label = (t) => t.title || (t.purpose === 'pickup' ? 'Pickup' : t.purpose === 'outbound' ? 'Outbound' : 'Trip');
const fmtWhen = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16);

/** Trips that overlap this window for the same vehicle or driver. */
const findConflicts = async (tenantId, { vehicleId, driverId, start, end, exceptId }) => {
  if (!start) return [];
  const window = [start.getTime(), end ? end.getTime() : start.getTime() + 4 * HOUR];
  const or = [{ vehicle_id: vehicleId }];
  if (driverId) or.push({ driver_id: driverId });
  const rows = await db.VehicleTrip.findAll({
    where: { tenant_id: tenantId, status: { [Op.in]: ACTIVE }, [Op.or]: or, ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}) },
    include: tripInclude,
  });
  return rows.map((r) => r.get({ plain: true })).filter((t) => overlap(interval(t), window)).map((t) => ({
    tripId: t.id,
    kind: t.vehicle_id === Number(vehicleId) ? 'vehicle' : 'driver',
    text: `${t.vehicle_id === Number(vehicleId) ? `${t.vehicle?.code || 'The vehicle'} is` : `${userName(t.driver) || 'The driver'} is`} already on "${label(t)}" (${fmtWhen(interval(t)[0])} – ${fmtWhen(interval(t)[1])})`,
  }));
};

/** What is wrong with sending this vehicle and driver out on a date. Blocking issues need a manager's reason to override. */
const compliance = async (tenantId, vehicleId, driverId, onDate = today()) => {
  const blocking = [];
  const warnings = [];
  const vehicle = (await db.Vehicle.findOne({ where: { id: vehicleId, tenant_id: tenantId } }))?.get({ plain: true });
  if (!vehicle) throw ApiError.notFound('Vehicle not found');
  if (vehicle.status === 'retired') blocking.push({ code: 'retired', text: `${vehicle.code} is retired` });
  if (vehicle.status === 'out_of_service') blocking.push({ code: 'out_of_service', text: `${vehicle.code} is out of service` });
  if (vehicle.status === 'in_service') blocking.push({ code: 'in_service', text: `${vehicle.code} is in the workshop` });
  const ctx = await intel.loadContext(tenantId, [vehicle]);
  (ctx.docs.get(vehicleId) || []).forEach((d) => {
    const days = d.expiry_date ? daysUntil(d.expiry_date, onDate) : null;
    if (days != null && days < 0) blocking.push({ code: 'doc_expired', text: `${d.typeName} expired on ${d.expiry_date}` });
    else if (days != null && days <= (d.remind_days ?? 30)) warnings.push({ code: 'doc_soon', text: `${d.typeName} expires in ${days} day${days === 1 ? '' : 's'}` });
  });
  (ctx.plans.get(vehicleId) || []).forEach((p) => { if (p.status === 'overdue') warnings.push({ code: 'service_overdue', text: `${p.name} is overdue` }); });
  if (driverId) {
    const prof = await db.FleetDriver.findOne({ where: { tenant_id: tenantId, user_id: driverId }, raw: true });
    if (!prof || !prof.license_expiry) warnings.push({ code: 'no_licence', text: 'No driving licence expiry is recorded for this driver' });
    else {
      const days = daysUntil(prof.license_expiry, onDate);
      if (days < 0) blocking.push({ code: 'licence_expired', text: `The driver's licence expired on ${prof.license_expiry}` });
      else if (days <= 30) warnings.push({ code: 'licence_soon', text: `The driver's licence expires in ${days} day${days === 1 ? '' : 's'}` });
    }
  }
  return { blocking, warnings };
};

const check = async (tenantId, b) => {
  const start = toDate(b.plannedStart, 'The start time');
  const end = toDate(b.plannedEnd, 'The end time');
  if (start && end && end <= start) throw ApiError.badRequest('The end time must be after the start time');
  const vehicleId = Number(b.vehicleId);
  const driverId = b.driverId ? Number(b.driverId) : null;
  const c = await compliance(tenantId, vehicleId, driverId, start ? start.toISOString().slice(0, 10) : today());
  const conflicts = await findConflicts(tenantId, { vehicleId, driverId, start, end, exceptId: b.exceptTripId ? Number(b.exceptTripId) : null });
  return { ...c, conflicts };
};

/** Throws when the plan cannot go ahead: double bookings always stop it, compliance problems need an override reason. */
const assertAllowed = async (tenantId, b, userId, overrideReason) => {
  const r = await check(tenantId, b);
  if (r.conflicts.length) throw ApiError.conflict(r.conflicts.map((c) => c.text).join('. '));
  if (r.blocking.length) {
    if (!String(overrideReason || '').trim()) throw ApiError.conflict(`${r.blocking.map((x) => x.text).join('. ')}. A manager can override this by giving a reason.`);
    return { overridden: r.blocking.map((x) => x.text) };
  }
  return { overridden: [] };
};

const setVehicleStatusFromTrips = async (tenantId, vehicleId, t) => {
  const v = await db.Vehicle.findOne({ where: { id: vehicleId, tenant_id: tenantId }, transaction: t });
  if (!v || ['retired', 'out_of_service', 'in_service'].includes(v.status)) return;
  const running = await db.VehicleTrip.count({ where: { tenant_id: tenantId, vehicle_id: vehicleId, status: 'in_progress' }, transaction: t });
  const next = running ? 'on_trip' : 'available';
  if (v.status !== next) await v.update({ status: next }, { transaction: t });
};

const bumpOdometer = async (vehicleId, odometer, t) => {
  if (odometer == null) return;
  await db.Vehicle.update({ odometer }, { where: { id: vehicleId, odometer: { [Op.lt]: odometer } }, transaction: t });
};

const shape = (t) => ({
  ...t,
  odometerMissing: t.status === 'completed' && (t.start_odometer == null || t.end_odometer == null),
});

const list = async (tenantId, f = {}) => {
  const where = { tenant_id: tenantId };
  if (f.vehicleId) where.vehicle_id = Number(f.vehicleId);
  if (f.driverId) where.driver_id = Number(f.driverId);
  if (f.status) where.status = f.status;
  if (PURPOSES.includes(f.purpose)) where.purpose = f.purpose;
  const from = isoDate(f.from);
  const to = isoDate(f.to);
  if (from || to) {
    where[Op.and] = [{ [Op.or]: [
      { planned_start: { ...(from ? { [Op.gte]: `${from} 00:00:00` } : {}), ...(to ? { [Op.lte]: `${to} 23:59:59` } : {}) } },
      { actual_start: { ...(from ? { [Op.gte]: `${from} 00:00:00` } : {}), ...(to ? { [Op.lte]: `${to} 23:59:59` } : {}) } },
    ] }];
  }
  const term = String(f.search || '').trim();
  if (term) {
    const s = `%${term}%`;
    where[Op.and] = [...(where[Op.and] || []), { [Op.or]: [{ title: { [Op.like]: s } }, { from_location: { [Op.like]: s } }, { to_location: { [Op.like]: s } }, { '$vehicle.plate_number$': { [Op.like]: s } }, { '$vehicle.code$': { [Op.like]: s } }] }];
  }
  const { count, rows } = await db.VehicleTrip.findAndCountAll({
    where, include: tripInclude, order: [[db.sequelize.literal('COALESCE(VehicleTrip.actual_start, VehicleTrip.planned_start)'), 'DESC'], ['id', 'DESC']],
    offset: f.offset, limit: f.limit, distinct: true, subQuery: false,
  });
  return { trips: rows.map((r) => shape(r.get({ plain: true }))), total: count };
};

/** Trips between two dates, for the timeline board, with every vehicle that can be booked. */
const board = async (tenantId, f = {}) => {
  const from = isoDate(f.from) || today();
  const to = isoDate(f.to) || addDays(from, 6);
  const start = new Date(`${from}T00:00:00`);
  const end = new Date(`${to}T23:59:59`);
  const [vehicles, trips] = await Promise.all([
    db.Vehicle.findAll({ where: { tenant_id: tenantId, status: { [Op.ne]: 'retired' } }, attributes: ['id', 'code', 'plate_number', 'plate_source', 'plate_code', 'make', 'model', 'status', 'vehicle_type'], order: [['code', 'ASC']], raw: true }),
    db.VehicleTrip.findAll({ where: { tenant_id: tenantId, status: { [Op.ne]: 'cancelled' } }, include: tripInclude }),
  ]);
  const win = [start.getTime(), end.getTime()];
  const inRange = trips.map((r) => r.get({ plain: true })).filter((t) => overlap(interval(t), win)).map((t) => ({ ...shape(t), startMs: interval(t)[0], endMs: interval(t)[1] }));
  return { from, to, vehicles, trips: inRange };
};

const getById = async (tenantId, id) => {
  const t = await db.VehicleTrip.findOne({ where: { id, tenant_id: tenantId }, include: tripInclude });
  if (!t) throw ApiError.notFound('Trip not found');
  return shape(t.get({ plain: true }));
};

const create = async (tenantId, b, userId) => {
  const vehicleId = Number(b.vehicleId);
  if (!vehicleId) throw ApiError.badRequest('Choose a vehicle');
  const purpose = PURPOSES.includes(b.purpose) ? b.purpose : 'other';
  const start = toDate(b.plannedStart, 'The start time');
  const end = toDate(b.plannedEnd, 'The end time');
  if (!start) throw ApiError.badRequest('Enter when the trip starts');
  if (end && end <= start) throw ApiError.badRequest('The end time must be after the start time');
  const driverId = b.driverId ? Number(b.driverId) : null;
  if (driverId && !(await db.User.findOne({ where: { id: driverId, tenant_id: tenantId }, attributes: ['id'] }))) throw ApiError.badRequest('Choose a driver from the list');
  const { overridden } = await assertAllowed(tenantId, { ...b, vehicleId, driverId }, userId, b.overrideReason);
  let trip;
  await db.sequelize.transaction(async (t) => {
    trip = await db.VehicleTrip.create({
      tenant_id: tenantId, vehicle_id: vehicleId, driver_id: driverId, purpose,
      work_order_task_id: b.workOrderTaskId || null, outbound_id: b.outboundId || null,
      title: clean(b.title, 255), from_location: clean(b.fromLocation, 255), to_location: clean(b.toLocation, 255),
      planned_start: start, planned_end: end, load_qty: clean(b.loadQty, 80), notes: clean(b.notes, 5000), status: 'planned', created_by: userId,
    }, { transaction: t });
    await logEvent(tenantId, vehicleId, 'trip', `Trip planned: ${label(trip)}`, userId, t);
    if (overridden.length) await logEvent(tenantId, vehicleId, 'override', `Manager override (${String(b.overrideReason).slice(0, 200)}): ${overridden.join('; ')}`, userId, t);
  });
  return getById(tenantId, trip.id);
};

const findOwn = async (tenantId, id) => {
  const t = await db.VehicleTrip.findOne({ where: { id, tenant_id: tenantId } });
  if (!t) throw ApiError.notFound('Trip not found');
  return t;
};

const distanceOf = (a, b) => (a != null && b != null && b >= a ? Math.round((b - a) * 10) / 10 : null);

const update = async (tenantId, id, b, userId) => {
  const trip = await findOwn(tenantId, id);
  const patch = {};
  const editableSchedule = trip.status === 'planned';
  if (editableSchedule) {
    if (b.vehicleId !== undefined) patch.vehicle_id = Number(b.vehicleId);
    if (b.driverId !== undefined) patch.driver_id = b.driverId ? Number(b.driverId) : null;
    if (b.purpose !== undefined && PURPOSES.includes(b.purpose)) patch.purpose = b.purpose;
    if (b.plannedStart !== undefined) patch.planned_start = toDate(b.plannedStart, 'The start time');
    if (b.plannedEnd !== undefined) patch.planned_end = toDate(b.plannedEnd, 'The end time');
    if (b.title !== undefined) patch.title = clean(b.title, 255);
    if (b.fromLocation !== undefined) patch.from_location = clean(b.fromLocation, 255);
    if (b.toLocation !== undefined) patch.to_location = clean(b.toLocation, 255);
  }
  if (b.loadQty !== undefined) patch.load_qty = clean(b.loadQty, 80);
  if (b.notes !== undefined) patch.notes = clean(b.notes, 5000);
  if (trip.status !== 'planned' && trip.status !== 'cancelled') {
    if (b.startOdometer !== undefined) patch.start_odometer = num(b.startOdometer);
    if (b.endOdometer !== undefined) patch.end_odometer = num(b.endOdometer);
  }
  const startOdo = patch.start_odometer !== undefined ? patch.start_odometer : trip.start_odometer == null ? null : Number(trip.start_odometer);
  const endOdo = patch.end_odometer !== undefined ? patch.end_odometer : trip.end_odometer == null ? null : Number(trip.end_odometer);
  if (startOdo != null && endOdo != null && endOdo < startOdo) throw ApiError.badRequest('The end odometer cannot be lower than the start odometer');
  if (patch.start_odometer !== undefined || patch.end_odometer !== undefined) patch.distance_km = distanceOf(startOdo, endOdo);
  if (editableSchedule && (patch.vehicle_id || patch.driver_id !== undefined || patch.planned_start || patch.planned_end)) {
    const merged = { ...trip.get({ plain: true }), ...patch };
    const conflicts = await findConflicts(tenantId, { vehicleId: merged.vehicle_id, driverId: merged.driver_id, start: merged.planned_start ? new Date(merged.planned_start) : null, end: merged.planned_end ? new Date(merged.planned_end) : null, exceptId: id });
    if (conflicts.length) throw ApiError.conflict(conflicts.map((c) => c.text).join('. '));
    if (patch.vehicle_id && patch.vehicle_id !== trip.vehicle_id) {
      const c = await compliance(tenantId, merged.vehicle_id, merged.driver_id, merged.planned_start ? new Date(merged.planned_start).toISOString().slice(0, 10) : today());
      if (c.blocking.length && !String(b.overrideReason || '').trim()) throw ApiError.conflict(`${c.blocking.map((x) => x.text).join('. ')}. A manager can override this by giving a reason.`);
    }
  }
  await db.sequelize.transaction(async (t) => {
    await trip.update(patch, { transaction: t });
    if (patch.end_odometer != null) await bumpOdometer(trip.vehicle_id, patch.end_odometer, t);
    await logEvent(tenantId, trip.vehicle_id, 'trip', `Trip updated: ${label(trip)}`, userId, t);
  });
  return getById(tenantId, id);
};

const start = async (tenantId, id, b, userId) => {
  const trip = await findOwn(tenantId, id);
  if (trip.status !== 'planned') throw ApiError.conflict('Only a planned trip can be started');
  const vehicle = await db.Vehicle.findOne({ where: { id: trip.vehicle_id, tenant_id: tenantId } });
  if (['retired', 'out_of_service', 'in_service'].includes(vehicle.status)) throw ApiError.conflict(`${vehicle.code} cannot start a trip while it is ${vehicle.status.replace('_', ' ')}`);
  const running = await db.VehicleTrip.findOne({ where: { tenant_id: tenantId, vehicle_id: trip.vehicle_id, status: 'in_progress', id: { [Op.ne]: id } } });
  if (running) throw ApiError.conflict(`${vehicle.code} is still on another trip. Complete that trip first.`);
  const odo = b.startOdometer !== undefined && b.startOdometer !== '' ? num(b.startOdometer) : Number(vehicle.odometer);
  if (odo == null || odo < Number(vehicle.odometer)) throw ApiError.badRequest(`The start odometer cannot be below the last reading (${Number(vehicle.odometer)} km)`);
  await db.sequelize.transaction(async (t) => {
    await trip.update({ status: 'in_progress', actual_start: new Date(), start_odometer: odo }, { transaction: t });
    await bumpOdometer(trip.vehicle_id, odo, t);
    await setVehicleStatusFromTrips(tenantId, trip.vehicle_id, t);
    await logEvent(tenantId, trip.vehicle_id, 'trip', `Trip started: ${label(trip)}`, userId, t);
  });
  return getById(tenantId, id);
};

const complete = async (tenantId, id, b, userId) => {
  const trip = await findOwn(tenantId, id);
  if (!ACTIVE.includes(trip.status)) throw ApiError.conflict('This trip is already closed');
  const endOdo = num(b.endOdometer);
  if (endOdo == null) throw ApiError.badRequest('Enter the end odometer reading');
  const startOdo = trip.start_odometer == null ? (b.startOdometer !== undefined ? num(b.startOdometer) : null) : Number(trip.start_odometer);
  if (startOdo != null && endOdo < startOdo) throw ApiError.badRequest('The end odometer cannot be lower than the start odometer');
  await db.sequelize.transaction(async (t) => {
    await trip.update({
      status: 'completed', actual_start: trip.actual_start || new Date(), actual_end: new Date(),
      start_odometer: startOdo, end_odometer: endOdo, distance_km: distanceOf(startOdo, endOdo),
      load_qty: b.loadQty !== undefined ? clean(b.loadQty, 80) : trip.load_qty,
      notes: b.notes !== undefined ? clean(b.notes, 5000) : trip.notes,
    }, { transaction: t });
    await bumpOdometer(trip.vehicle_id, endOdo, t);
    await setVehicleStatusFromTrips(tenantId, trip.vehicle_id, t);
    await logEvent(tenantId, trip.vehicle_id, 'trip', `Trip completed: ${label(trip)}${distanceOf(startOdo, endOdo) != null ? ` (${distanceOf(startOdo, endOdo)} km)` : ''}`, userId, t);
  });
  return getById(tenantId, id);
};

const cancel = async (tenantId, id, reason, userId) => {
  const trip = await findOwn(tenantId, id);
  if (!ACTIVE.includes(trip.status)) throw ApiError.conflict('Only a planned or running trip can be cancelled');
  await db.sequelize.transaction(async (t) => {
    await trip.update({ status: 'cancelled', notes: [trip.notes, reason ? `Cancelled: ${String(reason).slice(0, 300)}` : null].filter(Boolean).join('\n') }, { transaction: t });
    await setVehicleStatusFromTrips(tenantId, trip.vehicle_id, t);
    await logEvent(tenantId, trip.vehicle_id, 'trip', `Trip cancelled: ${label(trip)}${reason ? ` — ${String(reason).slice(0, 200)}` : ''}`, userId, t);
  });
  return getById(tenantId, id);
};

const remove = async (tenantId, id, userId) => {
  const trip = await findOwn(tenantId, id);
  if (trip.status === 'in_progress') throw ApiError.conflict('Complete or cancel a running trip instead of deleting it');
  const fuel = await db.VehicleFuelLog.count({ where: { tenant_id: tenantId, trip_id: id } });
  if (fuel) throw ApiError.conflict('Fuel is logged against this trip, so it cannot be deleted. Cancel it instead.');
  await trip.destroy();
  await logEvent(tenantId, trip.vehicle_id, 'trip', `Trip deleted: ${label(trip)}`, userId);
  return { deleted: true };
};

/* ─────────────── Smart suggestions ─────────────── */

const toKg = (qty, uom) => {
  const n = num(qty);
  if (n == null) return null;
  const u = String(uom || '').toLowerCase();
  if (/ton|mt/.test(u)) return n * 1000;
  if (/^(kg|kgs|kilo)/.test(u)) return n;
  return null;
};

const suggest = async (tenantId, b) => {
  const day = isoDate(b.date) || today();
  const start = b.plannedStart ? toDate(b.plannedStart, 'The start time') : new Date(`${day}T06:00:00`);
  const end = b.plannedEnd ? toDate(b.plannedEnd, 'The end time') : new Date(start.getTime() + 8 * HOUR);
  const driverId = b.driverId ? Number(b.driverId) : null;
  const kg = toKg(b.qty, b.uom);
  const vehicles = (await db.Vehicle.findAll({ where: { tenant_id: tenantId, status: { [Op.ne]: 'retired' } }, order: [['code', 'ASC']] })).map((v) => v.get({ plain: true }));
  const ctx = await intel.loadContext(tenantId, vehicles);
  const busy = await db.VehicleTrip.findAll({ where: { tenant_id: tenantId, status: { [Op.in]: ACTIVE }, vehicle_id: vehicles.map((v) => v.id), ...(b.exceptTripId ? { id: { [Op.ne]: Number(b.exceptTripId) } } : {}) }, include: tripInclude });
  const busyBy = new Map();
  busy.map((r) => r.get({ plain: true })).filter((t) => overlap(interval(t), [start.getTime(), end.getTime()])).forEach((t) => busyBy.set(t.vehicle_id, t));
  const out = vehicles.map((v) => {
    const reasons = [];
    let score = 50;
    const add = (type, text, delta) => { reasons.push({ type, text }); score += delta; };
    if (busyBy.has(v.id)) add('block', `Already booked: ${label(busyBy.get(v.id))}`, -200);
    if (v.status === 'out_of_service') add('block', 'Out of service', -200);
    if (v.status === 'in_service') add('block', 'In the workshop', -200);
    (ctx.docs.get(v.id) || []).forEach((d) => {
      const days = d.expiry_date ? daysUntil(d.expiry_date, day) : null;
      if (days != null && days < 0) add('block', `${d.typeName} will have expired`, -200);
      else if (days != null && days <= (d.remind_days ?? 30)) add('warn', `${d.typeName} expires in ${days} day${days === 1 ? '' : 's'}`, -8);
    });
    (ctx.plans.get(v.id) || []).forEach((p) => { if (p.status === 'overdue') add('warn', `${p.name} is overdue`, -10); else if (p.status === 'soon') add('warn', `${p.name} is due soon`, -3); });
    if (kg != null && v.capacity_kg != null) {
      if (kg > Number(v.capacity_kg)) add('warn', `Load of ${Math.round(kg).toLocaleString()} kg is above its ${Number(v.capacity_kg).toLocaleString()} kg capacity`, -25);
      else add('good', `Fits the load (${Math.round(kg).toLocaleString()} of ${Number(v.capacity_kg).toLocaleString()} kg)`, 15);
    } else if (kg != null) add('info', 'Capacity is not recorded', -2);
    if (driverId && v.default_driver_id === driverId) add('good', "This driver's usual vehicle", 12);
    const health = intel.vehicleHealth(v, ctx);
    score += health.score / 10;
    return { vehicle: { id: v.id, code: v.code, plate_number: v.plate_number, plate_source: v.plate_source, plate_code: v.plate_code, make: v.make, model: v.model, vehicle_type: v.vehicle_type, status: v.status, capacity_kg: v.capacity_kg, odometer: v.odometer }, ok: !reasons.some((r) => r.type === 'block'), score: Math.round(score), health: { score: health.score, level: health.level }, reasons };
  });
  out.sort((a, b2) => (b2.ok - a.ok) || (b2.score - a.score));
  return out;
};

/* ─────────────── Links with pickups and outbound ─────────────── */

/** Called when operations assigns a pickup task to a driver with a vehicle (or clears the vehicle). */
const syncPickup = async (tenantId, taskId, { vehicleId, driverId, overrideReason } = {}, user) => {
  const task = await db.WorkOrderTask.findOne({
    where: { id: taskId },
    include: [{ model: db.WorkOrder, as: 'workOrder', required: true, where: { tenant_id: tenantId }, include: [{ model: db.Deal, as: 'deal', required: false, attributes: ['id', 'pickup_location', 'title'] }] }],
  });
  if (!task) throw ApiError.notFound('Pickup task not found');
  const existing = await db.VehicleTrip.findOne({ where: { tenant_id: tenantId, work_order_task_id: taskId, status: 'planned' } });
  if (!vehicleId) {
    if (existing) await cancel(tenantId, existing.id, 'Vehicle removed from the pickup', user?.id);
    await db.WorkOrderTask.update({ vehicle_id: null }, { where: { id: taskId } });
    return null;
  }
  const day = isoDate(task.start_date) || today();
  const body = {
    vehicleId: Number(vehicleId), driverId: driverId || task.assigned_to || null, purpose: 'pickup', workOrderTaskId: taskId,
    title: `Pickup — ${task.workOrder?.title || `Work order #${task.work_order_id}`}`,
    toLocation: task.workOrder?.deal?.pickup_location || null,
    plannedStart: `${day}T08:00:00`, plannedEnd: `${day}T12:00:00`, overrideReason,
  };
  let trip;
  if (existing) trip = await update(tenantId, existing.id, { ...body }, user?.id);
  else trip = await create(tenantId, body, user?.id);
  await db.WorkOrderTask.update({ vehicle_id: Number(vehicleId) }, { where: { id: taskId } });
  return trip;
};

/** The driver app started or finished the pickup: keep the trip in step. Never breaks the driver's action. */
const pickupStarted = async (tenantId, taskId) => {
  try {
    const trip = await db.VehicleTrip.findOne({ where: { tenant_id: tenantId, work_order_task_id: taskId, status: 'planned' } });
    if (!trip) return;
    const v = await db.Vehicle.findOne({ where: { id: trip.vehicle_id, tenant_id: tenantId } });
    await db.sequelize.transaction(async (t) => {
      await trip.update({ status: 'in_progress', actual_start: new Date(), start_odometer: v ? Number(v.odometer) : null }, { transaction: t });
      await setVehicleStatusFromTrips(tenantId, trip.vehicle_id, t);
      await logEvent(tenantId, trip.vehicle_id, 'trip', `Trip started by the driver: ${label(trip)}`, null, t);
    });
  } catch (e) { logger.error(`Fleet: could not start the pickup trip: ${e.message}`); }
};

const pickupCompleted = async (tenantId, taskId, { quantity, uom } = {}) => {
  try {
    const trip = await db.VehicleTrip.findOne({ where: { tenant_id: tenantId, work_order_task_id: taskId, status: { [Op.in]: ACTIVE } } });
    if (!trip) return;
    await db.sequelize.transaction(async (t) => {
      await trip.update({ status: 'completed', actual_start: trip.actual_start || new Date(), actual_end: new Date(), load_qty: [quantity, uom].filter(Boolean).join(' ') || trip.load_qty }, { transaction: t });
      await setVehicleStatusFromTrips(tenantId, trip.vehicle_id, t);
      await logEvent(tenantId, trip.vehicle_id, 'trip', `Pickup completed by the driver: ${label(trip)}`, null, t);
    });
  } catch (e) { logger.error(`Fleet: could not complete the pickup trip: ${e.message}`); }
};

/** Gatepass issued with a fleet vehicle: record the dispatch as a completed outbound trip. */
const outboundDispatched = async (tenantId, outbound, userId) => {
  try {
    if (!outbound.vehicle_id) return;
    const exists = await db.VehicleTrip.count({ where: { tenant_id: tenantId, outbound_id: outbound.id } });
    if (exists) return;
    const now = new Date();
    await db.sequelize.transaction(async (t) => {
      const trip = await db.VehicleTrip.create({
        tenant_id: tenantId, vehicle_id: outbound.vehicle_id, purpose: 'outbound', outbound_id: outbound.id,
        title: `Outbound ${outbound.outbound_number || `#${outbound.id}`}${outbound.gatepass_number ? ` (${outbound.gatepass_number})` : ''}`,
        planned_start: now, actual_start: now, actual_end: now, status: 'completed', created_by: userId || null,
      }, { transaction: t });
      await logEvent(tenantId, outbound.vehicle_id, 'trip', `Dispatched on ${label(trip)}`, userId, t);
    });
  } catch (e) { logger.error(`Fleet: could not record the outbound trip: ${e.message}`); }
};

module.exports = {
  PURPOSES, check, compliance, findConflicts, list, board, getById, create, update, start, complete, cancel, remove,
  suggest, syncPickup, pickupStarted, pickupCompleted, outboundDispatched, setVehicleStatusFromTrips, bumpOdometer,
};
