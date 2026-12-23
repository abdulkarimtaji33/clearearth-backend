/** Fleet dashboard and alerts. Everything is computed from the records on demand. */
const {
  db, Op, today, daysUntil, addDays, round2, userAttrs,
} = require('./common');
const intel = require('./intel');
const driverService = require('./driver.service');

const SEV = { high: 0, medium: 1, low: 2 };

const vehiclePlate = (v) => [v.plate_source, v.plate_code, v.plate_number].filter(Boolean).join(' ');

/**
 * Everything that needs attention, worst first. `key` is stable for the same problem, which the daily reminder
 * uses so the same item is not announced twice.
 */
const collectAlerts = async (tenantId, prepared = null) => {
  const vehicles = prepared?.vehicles || (await db.Vehicle.findAll({ where: { tenant_id: tenantId, status: { [Op.ne]: 'retired' } } })).map((v) => v.get({ plain: true }));
  const ctx = prepared?.ctx || await intel.loadContext(tenantId, vehicles);
  const alerts = [];
  const push = (a) => alerts.push({ link: `/erp/fleet/vehicles/${a.vehicleId}`, ...a });
  const bucket = (days) => (days < 0 ? `expired-w${Math.floor(daysUntil(today(), '2020-01-01') / 7)}` : days <= 7 ? 'd7' : days <= 30 ? 'd30' : 'd60');

  vehicles.forEach((v) => {
    (ctx.docs.get(v.id) || []).forEach((d) => {
      if (d.state === 'expired') push({ type: 'doc', key: `doc:${d.id}:${bucket(d.days)}`, severity: 'high', title: `${d.typeName} expired`, detail: `${v.code} (${vehiclePlate(v)}) — expired ${Math.abs(d.days)} day${Math.abs(d.days) === 1 ? '' : 's'} ago`, vehicleId: v.id, vehicleCode: v.code, dueDate: d.expiry_date, daysLeft: d.days, link: `/erp/fleet/vehicles/${v.id}?tab=documents` });
      else if (d.state === 'soon') push({ type: 'doc', key: `doc:${d.id}:${bucket(d.days)}`, severity: d.days <= 7 ? 'high' : 'medium', title: `${d.typeName} expires in ${d.days} day${d.days === 1 ? '' : 's'}`, detail: `${v.code} (${vehiclePlate(v)}) — ${d.expiry_date}`, vehicleId: v.id, vehicleCode: v.code, dueDate: d.expiry_date, daysLeft: d.days, link: `/erp/fleet/vehicles/${v.id}?tab=documents` });
    });
    (ctx.plans.get(v.id) || []).forEach((p) => {
      if (p.status === 'overdue') push({ type: 'service', key: `plan:${p.id}:overdue-${p.dueDate || p.dueKm}`, severity: 'high', title: `${p.name} overdue`, detail: `${v.code} (${vehiclePlate(v)})${p.kmRemaining != null && p.kmRemaining <= 0 ? ` — ${Math.abs(Math.round(p.kmRemaining)).toLocaleString()} km over` : ''}${p.dueDate && p.daysToDate < 0 ? ` — ${Math.abs(p.daysToDate)} days late` : ''}`, vehicleId: v.id, vehicleCode: v.code, dueDate: p.dueDate, daysLeft: p.daysToDate, link: `/erp/fleet/vehicles/${v.id}?tab=maintenance` });
      else if (p.status === 'soon') push({ type: 'service', key: `plan:${p.id}:soon-${p.dueDate || p.dueKm}`, severity: 'medium', title: `${p.name} due soon`, detail: `${v.code} (${vehiclePlate(v)})${p.kmRemaining != null ? ` — in ${Math.max(0, Math.round(p.kmRemaining)).toLocaleString()} km` : ''}${p.estimatedDate ? ` (about ${p.estimatedDate})` : ''}`, vehicleId: v.id, vehicleCode: v.code, dueDate: p.estimatedDate, daysLeft: p.estimatedDate ? daysUntil(p.estimatedDate) : null, link: `/erp/fleet/vehicles/${v.id}?tab=maintenance` });
    });
    if (v.lease_end) {
      const days = daysUntil(v.lease_end);
      if (days <= 60) push({ type: 'lease', key: `lease:${v.id}:${days < 0 ? 'ended' : days <= 30 ? 'd30' : 'd60'}`, severity: days < 0 ? 'high' : 'medium', title: days < 0 ? 'Lease ended' : `Lease ends in ${days} day${days === 1 ? '' : 's'}`, detail: `${v.code} (${vehiclePlate(v)}) — ${v.lease_end}`, vehicleId: v.id, vehicleCode: v.code, dueDate: v.lease_end, daysLeft: days });
    }
    const fa = ctx.fuel.get(v.id);
    if (fa) {
      intel.recentAnomalies(fa, ctx.fuelLogs?.get(v.id) || []).slice(0, 3).forEach((l) => {
        const f = (fa.byId.get(l.id)?.flags || []).find((x) => x.severity !== 'low');
        if (f) push({ type: 'fuel', key: `fuel:${l.id}`, severity: f.severity === 'high' ? 'high' : 'medium', title: 'Fuel warning', detail: `${v.code} (${vehiclePlate(v)}) — ${f.label}, ${String(l.fuel_date).slice(0, 10)}`, vehicleId: v.id, vehicleCode: v.code, link: `/erp/fleet/vehicles/${v.id}?tab=fuel` });
      });
    }
  });

  const licences = await db.FleetDriver.findAll({ where: { tenant_id: tenantId, license_expiry: { [Op.ne]: null } }, include: [{ model: db.User, as: 'user', attributes: userAttrs }], raw: false });
  licences.map((l) => l.get({ plain: true })).forEach((l) => {
    const st = driverService.licenceState(l.license_expiry);
    const name = [l.user?.first_name, l.user?.last_name].filter(Boolean).join(' ') || 'A driver';
    if (st.state === 'expired') push({ type: 'licence', key: `lic:${l.user_id}:${bucket(st.days)}`, severity: 'high', title: 'Driving licence expired', detail: `${name} — expired ${Math.abs(st.days)} days ago`, vehicleId: null, dueDate: l.license_expiry, daysLeft: st.days, link: '/erp/fleet/drivers' });
    else if (st.state === 'soon') push({ type: 'licence', key: `lic:${l.user_id}:${bucket(st.days)}`, severity: st.days <= 7 ? 'high' : 'medium', title: `Driving licence expires in ${st.days} days`, detail: `${name} — ${l.license_expiry}`, vehicleId: null, dueDate: l.license_expiry, daysLeft: st.days, link: '/erp/fleet/drivers' });
  });

  const longWorkshop = await db.VehicleServiceRecord.findAll({ where: { tenant_id: tenantId, status: 'in_progress', downtime_start: { [Op.lte]: new Date(Date.now() - 7 * 86400000) } }, include: [{ model: db.Vehicle, as: 'vehicle', attributes: ['id', 'code', 'plate_number', 'plate_source', 'plate_code'] }] });
  longWorkshop.map((r) => r.get({ plain: true })).forEach((r) => push({ type: 'workshop', key: `workshop:${r.id}`, severity: 'medium', title: 'In the workshop for over a week', detail: `${r.vehicle.code} (${vehiclePlate(r.vehicle)}) — ${r.service_type}`, vehicleId: r.vehicle_id, vehicleCode: r.vehicle.code, link: `/erp/fleet/vehicles/${r.vehicle_id}?tab=maintenance` }));

  const rejected = await Promise.all([db.VehicleFuelLog, db.VehicleServiceRecord, db.VehicleOtherCost].map((M) => M.count({ where: { tenant_id: tenantId, accounts_status: 'rejected' } })));
  const rejectedTotal = rejected.reduce((a, b) => a + b, 0);
  if (rejectedTotal) push({ type: 'cost', key: 'rejected-costs', severity: 'medium', title: `${rejectedTotal} fleet cost${rejectedTotal === 1 ? '' : 's'} rejected by Accounts`, detail: 'Correct and send them again', vehicleId: null, link: '/erp/fleet/costs?status=rejected' });

  const noOdo = await db.VehicleTrip.count({ where: { tenant_id: tenantId, status: 'completed', [Op.or]: [{ start_odometer: null }, { end_odometer: null }], actual_start: { [Op.gte]: new Date(Date.now() - 30 * 86400000) } } });
  if (noOdo) push({ type: 'trip', key: 'trips-no-odometer', severity: 'low', title: `${noOdo} completed trip${noOdo === 1 ? '' : 's'} without odometer readings`, detail: 'Add the readings so distance and cost per km are correct', vehicleId: null, link: '/erp/fleet/trips?missing=odometer' });

  return alerts.sort((a, b) => SEV[a.severity] - SEV[b.severity] || (a.daysLeft ?? 9999) - (b.daysLeft ?? 9999));
};

const monthKey = (d) => String(d).slice(0, 7);

const lastMonths = (n) => {
  const out = [];
  const d = new Date();
  d.setUTCDate(1);
  for (let i = n - 1; i >= 0; i -= 1) {
    const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1));
    out.push(x.toISOString().slice(0, 7));
  }
  return out;
};

const dashboard = async (tenantId, { days = 90, showMoney = true } = {}) => {
  const span = [30, 90, 180, 365].includes(Number(days)) ? Number(days) : 90;
  const from = addDays(today(), -span);
  const all = (await db.Vehicle.findAll({ where: { tenant_id: tenantId }, include: [{ model: db.User, as: 'defaultDriver', attributes: userAttrs, required: false }] })).map((v) => v.get({ plain: true }));
  const vehicles = all.filter((v) => v.status !== 'retired');
  const ctx = await intel.loadContext(tenantId, vehicles);

  const [running, planned, tripsPeriod, fuel, services, others, lastTrips] = await Promise.all([
    db.VehicleTrip.findAll({ where: { tenant_id: tenantId, status: 'in_progress' }, include: [{ model: db.User, as: 'driver', attributes: userAttrs, required: false }] }),
    db.VehicleTrip.findAll({ where: { tenant_id: tenantId, status: 'planned', planned_start: { [Op.gte]: `${today()} 00:00:00` } }, include: [{ model: db.Vehicle, as: 'vehicle', attributes: ['id', 'code', 'plate_number'] }, { model: db.User, as: 'driver', attributes: userAttrs, required: false }], order: [['planned_start', 'ASC']], limit: 8 }),
    db.VehicleTrip.findAll({ where: { tenant_id: tenantId, status: { [Op.in]: ['completed', 'in_progress'] }, actual_start: { [Op.gte]: `${from} 00:00:00` } }, attributes: ['vehicle_id', 'actual_start', 'distance_km'], raw: true }),
    db.VehicleFuelLog.findAll({ where: { tenant_id: tenantId, fuel_date: { [Op.gte]: from }, accounts_status: { [Op.in]: ['pending', 'approved'] } }, attributes: ['vehicle_id', 'fuel_date', 'litres', 'total_amount'], raw: true }),
    db.VehicleServiceRecord.findAll({ where: { tenant_id: tenantId, status: 'completed', service_date: { [Op.gte]: from }, accounts_status: { [Op.in]: ['pending', 'approved', 'none'] } }, attributes: ['vehicle_id', 'service_date', 'total_amount', 'downtime_start', 'downtime_end'], raw: true }),
    db.VehicleOtherCost.findAll({ where: { tenant_id: tenantId, cost_date: { [Op.gte]: from }, accounts_status: { [Op.in]: ['pending', 'approved'] } }, attributes: ['vehicle_id', 'category', 'cost_date', 'amount'], raw: true }),
    db.VehicleTrip.findAll({ where: { tenant_id: tenantId, status: { [Op.in]: ['completed', 'in_progress', 'planned'] }, planned_start: { [Op.gte]: `${addDays(today(), -7)} 00:00:00` } }, attributes: ['vehicle_id'], raw: true }),
  ]);

  const runningBy = new Map(running.map((t) => [t.vehicle_id, t.get({ plain: true })]));
  const board = vehicles.map((v) => {
    const trip = runningBy.get(v.id);
    return {
      id: v.id, code: v.code, plate_number: v.plate_number, plate_source: v.plate_source, plate_code: v.plate_code, make: v.make, model: v.model, vehicle_type: v.vehicle_type, status: v.status,
      health: intel.vehicleHealth(v, ctx), papers: (ctx.docs.get(v.id) || []).some((d) => d.state === 'expired') ? 'expired' : (ctx.docs.get(v.id) || []).some((d) => d.state === 'soon') ? 'soon' : 'ok',
      driver: trip?.driver || v.defaultDriver || null,
      trip: trip ? { id: trip.id, title: trip.title, toLocation: trip.to_location, plannedEnd: trip.planned_end } : null,
    };
  });
  const byStatus = Object.fromEntries(['available', 'on_trip', 'in_service', 'out_of_service'].map((s) => [s, vehicles.filter((v) => v.status === s).length]));

  // Cost by type and by month (rejected and not-yet-submitted costs are left out).
  const costs = [];
  fuel.forEach((f) => costs.push({ vehicleId: f.vehicle_id, date: String(f.fuel_date).slice(0, 10), group: 'Fuel', amount: Number(f.total_amount) || 0, bucket: 'fuel' }));
  services.forEach((s) => costs.push({ vehicleId: s.vehicle_id, date: String(s.service_date).slice(0, 10), group: 'Maintenance and repairs', amount: Number(s.total_amount) || 0, bucket: 'maintenance' }));
  others.forEach((o) => costs.push({ vehicleId: o.vehicle_id, date: String(o.cost_date).slice(0, 10), group: o.category, amount: Number(o.amount) || 0, bucket: 'other' }));
  const totalCost = round2(costs.reduce((s, c) => s + c.amount, 0));
  const byGroup = new Map();
  costs.forEach((c) => byGroup.set(c.group, (byGroup.get(c.group) || 0) + c.amount));
  const months = lastMonths(6);
  const monthly = months.map((m) => ({ month: m, fuel: 0, maintenance: 0, other: 0 }));
  costs.forEach((c) => { const row = monthly.find((m) => m.month === monthKey(c.date)); if (row) row[c.bucket] += c.amount; });

  const km = Math.round(tripsPeriod.reduce((s, t) => s + (Number(t.distance_km) || 0), 0));
  const litres = round2(fuel.reduce((s, f) => s + Number(f.litres), 0));
  const effs = vehicles.map((v) => ctx.fuel.get(v.id)?.avgKmPerL90).filter((x) => x != null);

  // Utilisation: share of days in the period on which the vehicle made a trip.
  const daysByVehicle = new Map();
  tripsPeriod.forEach((t) => {
    const set = daysByVehicle.get(t.vehicle_id) || daysByVehicle.set(t.vehicle_id, new Set()).get(t.vehicle_id);
    set.add(new Date(t.actual_start).toISOString().slice(0, 10));
  });
  const perVehicle = vehicles.map((v) => {
    const c = costs.filter((x) => x.vehicleId === v.id).reduce((s, x) => s + x.amount, 0);
    const vkm = Math.round(tripsPeriod.filter((t) => t.vehicle_id === v.id).reduce((s, t) => s + (Number(t.distance_km) || 0), 0));
    return { id: v.id, code: v.code, plate: vehiclePlate(v), utilisation: Math.min(100, Math.round(((daysByVehicle.get(v.id)?.size || 0) / span) * 100)), km: vkm, cost: round2(c), costPerKm: vkm > 0 ? round2(c / vkm) : null };
  });
  const usedLastWeek = new Set(lastTrips.map((t) => t.vehicle_id));
  const idle = vehicles.filter((v) => v.status === 'available' && !usedLastWeek.has(v.id)).map((v) => ({ id: v.id, code: v.code, plate: vehiclePlate(v) }));
  const downtimeHours = Math.round(services.reduce((s, r) => s + (r.downtime_start && r.downtime_end ? (new Date(r.downtime_end) - new Date(r.downtime_start)) / 3600000 : 0), 0));
  const tripCount = tripsPeriod.length;

  const alerts = await collectAlerts(tenantId, { vehicles, ctx });
  const out = {
    days: span, showMoney,
    kpis: {
      fleet: vehicles.length, ...byStatus, alerts: alerts.length, alertsHigh: alerts.filter((a) => a.severity === 'high').length,
      trips: tripCount, km, litres, avgKmPerL: effs.length ? round2(effs.reduce((s, x) => s + x, 0) / effs.length) : null,
      utilisation: perVehicle.length ? Math.round(perVehicle.reduce((s, p) => s + p.utilisation, 0) / perVehicle.length) : 0,
      downtimeHours, idle: idle.length,
      avgHealth: board.length ? Math.round(board.reduce((s, b) => s + b.health.score, 0) / board.length) : null,
      ...(showMoney ? { cost: totalCost, costPerKm: km > 0 ? round2(totalCost / km) : null } : {}),
    },
    board, alerts: alerts.slice(0, 40), idle,
    upcomingTrips: planned.map((t) => t.get({ plain: true })),
    utilisation: perVehicle.sort((a, b) => b.utilisation - a.utilisation),
    ...(showMoney ? {
      byCategory: [...byGroup.entries()].map(([label, amount]) => ({ label, amount: round2(amount) })).sort((a, b) => b.amount - a.amount),
      monthly: monthly.map((m) => ({ ...m, fuel: round2(m.fuel), maintenance: round2(m.maintenance), other: round2(m.other) })),
      topCost: [...perVehicle].filter((p) => p.cost > 0).sort((a, b) => b.cost - a.cost).slice(0, 6),
    } : {}),
  };
  return out;
};

module.exports = { collectAlerts, dashboard, vehiclePlate };
