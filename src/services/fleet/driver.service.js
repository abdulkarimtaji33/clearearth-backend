/** Fleet drivers: licence details, current vehicle and month-to-date activity. A driver is a user; the licence profile is kept here. */
const fs = require('fs');
const config = require('../../config');
const ApiError = require('../../utils/apiError');
const {
  db, Op, clean, isoDate, today, daysUntil, addDays, userAttrs, uploadUrl,
} = require('./common');
const cost = require('./cost.service');

const licenceState = (expiry) => {
  if (!expiry) return { state: 'none', days: null };
  const days = daysUntil(expiry);
  if (days < 0) return { state: 'expired', days };
  if (days <= 30) return { state: 'soon', days };
  return { state: 'ok', days };
};

/** Users that are drivers: the Driver role, anyone with a licence profile and anyone set as a vehicle's usual driver. */
const driverUserIds = async (tenantId) => {
  const roles = await db.Role.findAll({ where: { [Op.or]: [{ tenant_id: tenantId }, { tenant_id: null }], name: 'driver' }, attributes: ['id'], raw: true });
  const byRole = roles.length ? await db.User.findAll({ where: { tenant_id: tenantId, status: 'active', role_id: roles.map((r) => r.id) }, attributes: ['id'], raw: true }) : [];
  const profiles = await db.FleetDriver.findAll({ where: { tenant_id: tenantId }, attributes: ['user_id'], raw: true });
  const usual = await db.Vehicle.findAll({ where: { tenant_id: tenantId, default_driver_id: { [Op.ne]: null } }, attributes: ['default_driver_id'], raw: true });
  return [...new Set([...byRole.map((u) => u.id), ...profiles.map((p) => p.user_id), ...usual.map((u) => u.default_driver_id)])];
};

const list = async (tenantId) => {
  const ids = await driverUserIds(tenantId);
  if (!ids.length) return [];
  const since = addDays(today(), -30);
  const [users, profiles, vehicles, running, trips, fuel] = await Promise.all([
    db.User.findAll({ where: { id: ids, tenant_id: tenantId }, attributes: [...userAttrs, 'status'], order: [['first_name', 'ASC']] }),
    db.FleetDriver.findAll({ where: { tenant_id: tenantId }, raw: true }),
    db.Vehicle.findAll({ where: { tenant_id: tenantId, default_driver_id: ids, status: { [Op.ne]: 'retired' } }, attributes: ['id', 'code', 'plate_number', 'plate_source', 'plate_code', 'make', 'model', 'default_driver_id', 'status'], raw: true }),
    db.VehicleTrip.findAll({ where: { tenant_id: tenantId, status: 'in_progress', driver_id: ids }, include: [{ model: db.Vehicle, as: 'vehicle', attributes: ['id', 'code', 'plate_number', 'plate_source', 'plate_code'] }] }),
    db.VehicleTrip.findAll({ where: { tenant_id: tenantId, driver_id: ids, status: 'completed', actual_start: { [Op.gte]: `${since} 00:00:00` } }, attributes: ['driver_id', 'distance_km'], raw: true }),
    db.VehicleFuelLog.findAll({ where: { tenant_id: tenantId, driver_id: ids, fuel_date: { [Op.gte]: since } }, attributes: ['driver_id', 'litres'], raw: true }),
  ]);
  return users.map((u) => {
    const p = profiles.find((x) => x.user_id === u.id) || null;
    const mine = trips.filter((t) => t.driver_id === u.id);
    const fills = fuel.filter((f) => f.driver_id === u.id);
    const current = running.find((r) => r.driver_id === u.id);
    return {
      ...u.get({ plain: true }),
      licence: { number: p?.license_no || null, class: p?.license_class || null, expiry: p?.license_expiry || null, hasFile: Boolean(p?.license_file), ...licenceState(p?.license_expiry) },
      usualVehicles: vehicles.filter((v) => v.default_driver_id === u.id),
      onTrip: current ? { tripId: current.id, title: current.title, vehicle: current.vehicle?.get({ plain: true }) } : null,
      last30: { trips: mine.length, km: Math.round(mine.reduce((s, t) => s + (Number(t.distance_km) || 0), 0)), fills: fills.length, litres: Math.round(fills.reduce((s, f) => s + Number(f.litres), 0)) },
    };
  });
};

const getById = async (tenantId, userId) => {
  const u = await db.User.findOne({ where: { id: userId, tenant_id: tenantId }, attributes: [...userAttrs, 'status'] });
  if (!u) throw ApiError.notFound('Driver not found');
  const p = await db.FleetDriver.findOne({ where: { tenant_id: tenantId, user_id: userId }, raw: true });
  const [trips, fuel, vehicles] = await Promise.all([
    db.VehicleTrip.findAll({ where: { tenant_id: tenantId, driver_id: userId }, include: [{ model: db.Vehicle, as: 'vehicle', attributes: ['id', 'code', 'plate_number', 'plate_source', 'plate_code'] }], order: [['id', 'DESC']], limit: 15 }),
    db.VehicleFuelLog.findAll({ where: { tenant_id: tenantId, driver_id: userId }, include: [{ model: db.Vehicle, as: 'vehicle', attributes: ['id', 'code', 'plate_number'] }], order: [['fuel_date', 'DESC'], ['id', 'DESC']], limit: 15 }),
    db.Vehicle.findAll({ where: { tenant_id: tenantId, default_driver_id: userId }, attributes: ['id', 'code', 'plate_number', 'plate_source', 'plate_code', 'make', 'model'], raw: true }),
  ]);
  return {
    ...u.get({ plain: true }),
    licence: { number: p?.license_no || null, class: p?.license_class || null, expiry: p?.license_expiry || null, fileUrl: p?.license_file || null, ...licenceState(p?.license_expiry) },
    emergencyContact: { name: p?.emergency_contact_name || null, phone: p?.emergency_contact_phone || null },
    notes: p?.notes || null,
    usualVehicles: vehicles, trips: trips.map((t) => t.get({ plain: true })), fuel: fuel.map((f) => f.get({ plain: true })),
  };
};

const upsert = async (tenantId, userId, b, file) => {
  const wipe = () => { if (file) fs.promises.unlink(file.path).catch(() => {}); };
  const u = await db.User.findOne({ where: { id: userId, tenant_id: tenantId }, attributes: ['id'] });
  if (!u) { wipe(); throw ApiError.notFound('Driver not found'); }
  const data = {
    license_no: clean(b.licenseNo, 60), license_class: clean(b.licenseClass, 40), license_expiry: isoDate(b.licenseExpiry),
    emergency_contact_name: clean(b.emergencyContactName, 150), emergency_contact_phone: clean(b.emergencyContactPhone, 40), notes: clean(b.notes, 3000),
  };
  const existing = await db.FleetDriver.findOne({ where: { tenant_id: tenantId, user_id: userId } });
  if (file) data.license_file = uploadUrl(config, file);
  if (existing) {
    if (file) cost.unlink(existing.license_file);
    await existing.update(data);
  } else await db.FleetDriver.create({ ...data, tenant_id: tenantId, user_id: userId });
  return getById(tenantId, userId);
};

module.exports = { licenceState, driverUserIds, list, getById, upsert };
