/** Fuel fills: logging with odometer checks, efficiency per fill, warnings, and handing the cost to Accounts. */
const fs = require('fs');
const config = require('../../config');
const ApiError = require('../../utils/apiError');
const {
  db, Op, clean, num, round2, isoDate, today, addDays, logEvent, userAttrs, uploadUrl,
} = require('./common');
const intel = require('./intel');
const cost = require('./cost.service');
const trips = require('./trip.service');

const vehicleBrief = ['id', 'code', 'plate_number', 'plate_source', 'plate_code', 'make', 'model', 'tank_litres', 'fuel_type'];
const include = [
  { model: db.Vehicle, as: 'vehicle', attributes: vehicleBrief },
  { model: db.User, as: 'driver', attributes: userAttrs, required: false },
  { model: db.User, as: 'creator', attributes: ['id', 'first_name', 'last_name'], required: false },
];

const fail = (file, message) => { if (file) fs.promises.unlink(file.path).catch(() => {}); throw ApiError.badRequest(message); };

/** Compare the odometer with the fills before and after this date; a lower reading than an earlier fill is almost always a typing mistake. */
const checkOdometer = async (tenantId, vehicleId, fuelDate, odometer, exceptId, confirm) => {
  if (odometer == null || confirm) return;
  const where = { tenant_id: tenantId, vehicle_id: vehicleId, odometer: { [Op.ne]: null }, ...(exceptId ? { id: { [Op.ne]: exceptId } } : {}) };
  const before = await db.VehicleFuelLog.findOne({ where: { ...where, fuel_date: { [Op.lte]: fuelDate } }, order: [['fuel_date', 'DESC'], ['id', 'DESC']], raw: true });
  if (before && Number(before.odometer) > odometer) throw ApiError.conflict(`The odometer (${odometer} km) is lower than the fill on ${String(before.fuel_date).slice(0, 10)} (${Number(before.odometer)} km). Check the reading.`);
  const after = await db.VehicleFuelLog.findOne({ where: { ...where, fuel_date: { [Op.gt]: fuelDate } }, order: [['fuel_date', 'ASC'], ['id', 'ASC']], raw: true });
  if (after && Number(after.odometer) < odometer) throw ApiError.conflict(`The odometer (${odometer} km) is higher than the later fill on ${String(after.fuel_date).slice(0, 10)} (${Number(after.odometer)} km). Check the reading.`);
};

const money = (b, litres) => {
  const price = num(b.pricePerLitre);
  let total = num(b.totalAmount);
  if (total == null && price != null) total = round2(price * litres);
  total = round2(total ?? 0);
  const vat = Math.min(round2(num(b.vatAmount) ?? 0), total);
  return { total, vat, net: round2(total - vat), price: price ?? (litres > 0 && total > 0 ? Math.round((total / litres) * 1000) / 1000 : null) };
};

const fields = (b, litres) => {
  const m = money(b, litres);
  return {
    fuel_date: isoDate(b.fuelDate), odometer: num(b.odometer), litres,
    price_per_litre: m.price, net_amount: m.net, vat_amount: m.vat, total_amount: m.total,
    station: clean(b.station, 150), payment_method: clean(b.paymentMethod, 60), full_tank: b.fullTank === undefined ? true : b.fullTank === true || b.fullTank === 'true' || b.fullTank === 1 || b.fullTank === '1',
    notes: clean(b.notes, 2000), driver_id: b.driverId ? Number(b.driverId) : null, trip_id: b.tripId ? Number(b.tripId) : null,
  };
};

const list = async (tenantId, f = {}) => {
  const where = { tenant_id: tenantId };
  if (f.vehicleId) where.vehicle_id = Number(f.vehicleId);
  if (f.driverId) where.driver_id = Number(f.driverId);
  if (f.status) where.accounts_status = f.status;
  const from = isoDate(f.from);
  const to = isoDate(f.to);
  if (from || to) where.fuel_date = { ...(from ? { [Op.gte]: from } : {}), ...(to ? { [Op.lte]: to } : {}) };
  const { count, rows } = await db.VehicleFuelLog.findAndCountAll({ where, include, order: [['fuel_date', 'DESC'], ['id', 'DESC']], offset: f.offset, limit: f.limit, distinct: true });
  const page = rows.map((r) => r.get({ plain: true }));

  // Efficiency needs each vehicle's whole history, not only this page.
  const vehicleIds = [...new Set(page.map((p) => p.vehicle_id))];
  const history = vehicleIds.length ? await db.VehicleFuelLog.findAll({ where: { tenant_id: tenantId, vehicle_id: vehicleIds }, raw: true }) : [];
  const vehicles = vehicleIds.length ? await db.Vehicle.findAll({ where: { id: vehicleIds }, raw: true }) : [];
  const tripRows = vehicleIds.length ? await db.VehicleTrip.findAll({ where: { tenant_id: tenantId, vehicle_id: vehicleIds, status: { [Op.in]: ['in_progress', 'completed'] }, actual_start: { [Op.gte]: addDays(today(), -90) } }, attributes: ['vehicle_id', 'actual_start'], raw: true }) : [];
  const analysis = new Map();
  vehicles.forEach((v) => {
    const days = new Set(tripRows.filter((t) => t.vehicle_id === v.id).map((t) => new Date(t.actual_start).toISOString().slice(0, 10)));
    analysis.set(v.id, intel.analyseFuel(history.filter((h) => h.vehicle_id === v.id), v, days));
  });
  let logs = page.map((p) => {
    const a = analysis.get(p.vehicle_id)?.byId.get(p.id);
    return { ...p, kmPerL: a?.kmPerL ?? null, distance: a?.distance ?? null, flags: a?.flags || [] };
  });
  if (f.flagged === 'true' || f.flagged === true) logs = logs.filter((l) => l.flags.some((x) => x.severity !== 'low'));

  const sums = await db.VehicleFuelLog.findAll({
    where, attributes: [[db.sequelize.fn('SUM', db.sequelize.col('litres')), 'litres'], [db.sequelize.fn('SUM', db.sequelize.col('total_amount')), 'spend'], [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'fills']], raw: true,
  });
  const effs = [...analysis.values()].map((a) => a.avgKmPerL).filter((x) => x != null);
  return {
    logs, total: count,
    summary: { litres: Number(sums[0]?.litres) || 0, spend: Number(sums[0]?.spend) || 0, fills: Number(sums[0]?.fills) || 0, avgKmPerL: effs.length ? Math.round((effs.reduce((s, x) => s + x, 0) / effs.length) * 100) / 100 : null },
  };
};

const create = async (tenantId, b, file, userId) => {
  const vehicleId = Number(b.vehicleId);
  const litres = num(b.litres);
  const vehicle = vehicleId ? await db.Vehicle.findOne({ where: { id: vehicleId, tenant_id: tenantId } }) : null;
  if (!vehicle) fail(file, 'Choose a vehicle');
  if (litres == null || litres <= 0) fail(file, 'Enter the litres filled');
  const d = fields(b, litres);
  if (!d.fuel_date) fail(file, 'Enter the date');
  if (d.fuel_date > today()) fail(file, 'The date cannot be in the future');
  if (d.total_amount <= 0) fail(file, 'Enter the total amount paid');
  try { await checkOdometer(tenantId, vehicleId, d.fuel_date, d.odometer, null, b.confirmOdometer === true || b.confirmOdometer === 'true'); } catch (e) { if (file) fs.promises.unlink(file.path).catch(() => {}); throw e; }
  let row;
  await db.sequelize.transaction(async (t) => {
    row = await db.VehicleFuelLog.create({
      ...d, tenant_id: tenantId, vehicle_id: vehicleId, accounts_status: 'pending', created_by: userId,
      receipt_url: file ? uploadUrl(config, file) : null, receipt_name: file ? String(file.originalname).slice(0, 255) : null,
    }, { transaction: t });
    await trips.bumpOdometer(vehicleId, d.odometer, t);
    await logEvent(tenantId, vehicleId, 'fuel', `Fuel: ${litres} L${d.odometer != null ? ` at ${d.odometer} km` : ''}`, userId, t);
  });
  await cost.notifyAccounts(tenantId, 'fuel', row, vehicle.get({ plain: true }), userId);
  return getById(tenantId, row.id);
};

const getById = async (tenantId, id) => {
  const l = await db.VehicleFuelLog.findOne({ where: { id, tenant_id: tenantId }, include });
  if (!l) throw ApiError.notFound('Fuel record not found');
  const plain = l.get({ plain: true });
  const history = await db.VehicleFuelLog.findAll({ where: { tenant_id: tenantId, vehicle_id: plain.vehicle_id }, raw: true });
  const a = intel.analyseFuel(history, await db.Vehicle.findByPk(plain.vehicle_id, { raw: true }), null).byId.get(id);
  return { ...plain, kmPerL: a?.kmPerL ?? null, distance: a?.distance ?? null, flags: a?.flags || [] };
};

const update = async (tenantId, id, b, file, userId) => {
  const row = await db.VehicleFuelLog.findOne({ where: { id, tenant_id: tenantId } });
  if (!row) fail(file, 'Fuel record not found');
  try { cost.assertEditable(row); } catch (e) { if (file) fs.promises.unlink(file.path).catch(() => {}); throw e; }
  const litres = b.litres !== undefined ? num(b.litres) : Number(row.litres);
  if (litres == null || litres <= 0) fail(file, 'Enter the litres filled');
  const merged = { fuelDate: row.fuel_date, odometer: row.odometer, pricePerLitre: row.price_per_litre, totalAmount: row.total_amount, vatAmount: row.vat_amount, station: row.station, paymentMethod: row.payment_method, fullTank: row.full_tank, notes: row.notes, driverId: row.driver_id, tripId: row.trip_id, ...b };
  const d = fields(merged, litres);
  if (!d.fuel_date || d.total_amount <= 0) fail(file, 'Date and total amount are required');
  if (d.fuel_date > today()) fail(file, 'The date cannot be in the future');
  try { await checkOdometer(tenantId, row.vehicle_id, d.fuel_date, d.odometer, id, b.confirmOdometer === true || b.confirmOdometer === 'true'); } catch (e) { if (file) fs.promises.unlink(file.path).catch(() => {}); throw e; }
  const patch = { ...d };
  if (file) { cost.unlink(row.receipt_url); patch.receipt_url = uploadUrl(config, file); patch.receipt_name = String(file.originalname).slice(0, 255); }
  await db.sequelize.transaction(async (t) => {
    await row.update(patch, { transaction: t });
    await trips.bumpOdometer(row.vehicle_id, d.odometer, t);
    await logEvent(tenantId, row.vehicle_id, 'fuel', 'Fuel record updated', userId, t);
  });
  await cost.afterEdit(tenantId, 'fuel', row, userId);
  return getById(tenantId, id);
};

const remove = async (tenantId, id, userId) => {
  const row = await db.VehicleFuelLog.findOne({ where: { id, tenant_id: tenantId } });
  if (!row) throw ApiError.notFound('Fuel record not found');
  cost.assertEditable(row);
  await row.destroy();
  cost.unlink(row.receipt_url);
  await logEvent(tenantId, row.vehicle_id, 'fuel', `Fuel record deleted (${Number(row.litres)} L)`, userId);
  return { deleted: true };
};

/** What the quick-add form shows under the odometer field: the last reading and what to expect. */
const hint = async (tenantId, vehicleId) => {
  const v = await db.Vehicle.findOne({ where: { id: vehicleId, tenant_id: tenantId }, raw: true });
  if (!v) throw ApiError.notFound('Vehicle not found');
  const last = await db.VehicleFuelLog.findOne({ where: { tenant_id: tenantId, vehicle_id: vehicleId }, order: [['fuel_date', 'DESC'], ['id', 'DESC']], raw: true });
  const logs = await db.VehicleFuelLog.findAll({ where: { tenant_id: tenantId, vehicle_id: vehicleId }, raw: true });
  const a = intel.analyseFuel(logs, v, null);
  return {
    odometer: Number(v.odometer), tankLitres: v.tank_litres == null ? null : Number(v.tank_litres), fuelType: v.fuel_type,
    lastFill: last ? { date: String(last.fuel_date).slice(0, 10), odometer: last.odometer == null ? null : Number(last.odometer), litres: Number(last.litres), pricePerLitre: last.price_per_litre == null ? null : Number(last.price_per_litre), station: last.station } : null,
    avgKmPerL: a.avgKmPerL90 ?? a.avgKmPerL, defaultDriverId: v.default_driver_id,
  };
};

module.exports = { list, create, getById, update, remove, hint };
