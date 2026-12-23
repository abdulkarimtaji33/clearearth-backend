/**
 * The fleet calculations: paper expiry, service due dates, fuel efficiency and its warnings, and the health score.
 * Pure functions plus one loader that gathers everything needed for a set of vehicles in a few queries.
 */
const { db, Op, today, daysUntil, addDays, addMonths } = require('./common');

/** Papers that stop a vehicle being sent out once expired. */
const KEY_DOCS = ['registration', 'insurance'];

const docState = (doc, ref = today()) => {
  if (!doc.expiry_date) return { state: 'none', days: null };
  const days = daysUntil(doc.expiry_date, ref);
  if (days < 0) return { state: 'expired', days };
  if (days <= (doc.remind_days ?? 30)) return { state: 'soon', days };
  return { state: 'ok', days };
};

/** The newest paper of each type: a renewed paper replaces the old one, so old expiry dates never raise alarms. */
const currentDocs = (docs) => {
  const best = new Map();
  docs.forEach((d) => {
    const key = d.doc_type;
    const cur = best.get(key);
    const a = d.expiry_date || '9999-12-31';
    const b = cur ? (cur.expiry_date || '9999-12-31') : '';
    if (!cur || a > b || (a === b && d.id > cur.id)) best.set(key, d);
  });
  return [...best.values()].map((d) => ({ ...d, ...docState(d) }));
};

/** Average kilometres per day over the last 60 days from the odometer readings we have, or 0 when unknown. */
const dailyKm = (points) => {
  const cutoff = addDays(today(), -60);
  const p = points.filter((x) => x.odometer != null && x.date >= cutoff).sort((a, b) => a.date.localeCompare(b.date));
  if (p.length < 2) return 0;
  const span = daysUntil(p[p.length - 1].date, p[0].date);
  const km = Number(p[p.length - 1].odometer) - Number(p[0].odometer);
  return span >= 7 && km > 0 ? km / span : 0;
};

const planStatus = (plan, vehicle, perDay) => {
  const odo = Number(vehicle.odometer) || 0;
  const dueKm = plan.every_km && plan.last_done_km != null ? Number(plan.last_done_km) + Number(plan.every_km) : null;
  const dueDate = plan.every_months && plan.last_done_date ? addMonths(String(plan.last_done_date).slice(0, 10), Number(plan.every_months)) : null;
  const kmRemaining = dueKm != null ? dueKm - odo : null;
  let estDate = dueDate;
  if (kmRemaining != null && perDay > 0) {
    const byKm = addDays(today(), Math.max(0, Math.round(kmRemaining / perDay)));
    if (!estDate || byKm < estDate) estDate = byKm;
  }
  const daysToDate = dueDate ? daysUntil(dueDate) : null;
  const daysToEst = estDate ? daysUntil(estDate) : null;
  let status = 'ok';
  if (dueKm == null && !dueDate) status = 'unscheduled';
  else if ((kmRemaining != null && kmRemaining <= 0) || (daysToDate != null && daysToDate < 0)) status = 'overdue';
  else if ((kmRemaining != null && kmRemaining <= Math.max(500, (Number(plan.every_km) || 0) * 0.1)) || (daysToEst != null && daysToEst <= 14)) status = 'soon';
  return {
    status, dueKm, dueDate, kmRemaining, daysToDate, estimatedDate: estDate,
    // Progress through the service interval, 0 to 100 (over 100 means overdue).
    progress: (() => {
      const parts = [];
      if (dueKm != null && plan.every_km) parts.push(((odo - Number(plan.last_done_km)) / Number(plan.every_km)) * 100);
      if (dueDate && plan.every_months) {
        const total = daysUntil(dueDate, String(plan.last_done_date).slice(0, 10));
        if (total > 0) parts.push(((total - daysToDate) / total) * 100);
      }
      return parts.length ? Math.max(0, Math.round(Math.max(...parts))) : null;
    })(),
  };
};

/**
 * Walks a vehicle's fuel fills oldest to newest. Efficiency is measured between two full-tank fills
 * (litres of any part fills in between are added), which is the only honest way to measure it.
 * Each fill also gets warnings: odometer going backwards, more litres than the tank holds, fills too close
 * together, consumption well above the vehicle's own normal, and fuel bought on a day with no trip.
 */
const analyseFuel = (logs, vehicle, tripDays) => {
  const tank = Number(vehicle.tank_litres) || null;
  const sorted = [...logs].sort((a, b) => String(a.fuel_date).localeCompare(String(b.fuel_date)) || a.id - b.id);
  const out = [];
  const efficiencies = [];
  let lastOdo = null;
  let fullOdo = null;
  let litresSince = 0;
  sorted.forEach((l) => {
    const odo = l.odometer == null ? null : Number(l.odometer);
    const lit = Number(l.litres) || 0;
    const flags = [];
    let distance = null;
    let kmPerL = null;
    if (odo != null && lastOdo != null) {
      distance = odo - lastOdo;
      if (distance < 0) flags.push({ code: 'odometer_back', severity: 'high', label: 'Odometer is lower than the previous fill' });
      else if (distance < 30 && lit >= 20) flags.push({ code: 'close_fills', severity: 'medium', label: `Filled again after only ${Math.round(distance)} km` });
    }
    if (tank && lit > tank * 1.05) flags.push({ code: 'over_tank', severity: 'high', label: `${lit} L is more than the ${tank} L tank` });
    if (l.full_tank) {
      if (odo != null && fullOdo != null && odo > fullOdo && lit + litresSince > 0) {
        kmPerL = (odo - fullOdo) / (lit + litresSince);
        const earlier = efficiencies.filter((e) => String(e.date) < String(l.fuel_date) && String(e.date) >= addDays(String(l.fuel_date), -90));
        if (earlier.length >= 3) {
          const avg = earlier.reduce((s, e) => s + e.kmPerL, 0) / earlier.length;
          if (kmPerL < avg * 0.75) flags.push({ code: 'high_consumption', severity: 'medium', label: `Uses ${Math.round((1 - kmPerL / avg) * 100)}% more fuel than this vehicle's normal` });
        }
        efficiencies.push({ date: l.fuel_date, kmPerL });
      }
      if (odo != null) { fullOdo = odo; litresSince = 0; }
    } else litresSince += lit;
    if (tripDays && tripDays.size >= 3 && !tripDays.has(String(l.fuel_date).slice(0, 10))) flags.push({ code: 'no_trip', severity: 'low', label: 'No trip recorded on this day' });
    if (odo != null) lastOdo = odo;
    out.push({ id: l.id, kmPerL: kmPerL == null ? null : Math.round(kmPerL * 100) / 100, distance, flags });
  });
  const vals = efficiencies.map((e) => e.kmPerL);
  const recent = efficiencies.filter((e) => String(e.date) >= addDays(today(), -90)).map((e) => e.kmPerL);
  const avg = (a) => (a.length ? Math.round((a.reduce((s, v) => s + v, 0) / a.length) * 100) / 100 : null);
  return { byId: new Map(out.map((o) => [o.id, o])), avgKmPerL: avg(vals), avgKmPerL90: avg(recent) };
};

const healthFor = ({ vehicle, docs, plans, anomalies30 = 0 }) => {
  let score = 100;
  const issues = [];
  let docHit = 0;
  docs.forEach((d) => {
    if (d.state === 'expired') { docHit += 25; issues.push({ severity: 'high', text: `${d.typeName || d.doc_type} expired ${Math.abs(d.days)} day${Math.abs(d.days) === 1 ? '' : 's'} ago` }); }
    else if (d.state === 'soon') { docHit += 8; issues.push({ severity: 'medium', text: `${d.typeName || d.doc_type} expires in ${d.days} day${d.days === 1 ? '' : 's'}` }); }
  });
  score -= Math.min(docHit, 50);
  let planHit = 0;
  plans.forEach((p) => {
    if (p.status === 'overdue') { planHit += 20; issues.push({ severity: 'high', text: `${p.name} is overdue` }); }
    else if (p.status === 'soon') { planHit += 5; issues.push({ severity: 'medium', text: `${p.name} is due soon` }); }
  });
  score -= Math.min(planHit, 30);
  if (vehicle.status === 'in_service') { score -= 10; issues.push({ severity: 'info', text: 'In the workshop' }); }
  if (vehicle.status === 'out_of_service') { score -= 30; issues.push({ severity: 'high', text: 'Out of service' }); }
  if (anomalies30 > 0) { score -= Math.min(anomalies30 * 5, 15); issues.push({ severity: 'medium', text: `${anomalies30} fuel warning${anomalies30 === 1 ? '' : 's'} in the last 30 days` }); }
  score = Math.max(0, Math.min(100, score));
  return { score, level: score >= 85 ? 'good' : score >= 60 ? 'attention' : 'critical', issues };
};

/** Everything the list, profile and dashboard need for these vehicles, loaded together. */
const loadContext = async (tenantId, vehicles) => {
  const ids = vehicles.map((v) => v.id);
  const empty = { docs: new Map(), plans: new Map(), fuel: new Map(), tripDays: new Map(), points: new Map(), docTypes: new Map() };
  if (!ids.length) return empty;
  const since = addDays(today(), -400);
  const [docs, plans, fuel, trips, docTypes] = await Promise.all([
    db.VehicleDocument.findAll({ where: { tenant_id: tenantId, vehicle_id: ids }, raw: true }),
    db.VehicleServicePlan.findAll({ where: { tenant_id: tenantId, vehicle_id: ids, is_active: true }, raw: true }),
    db.VehicleFuelLog.findAll({ where: { tenant_id: tenantId, vehicle_id: ids, fuel_date: { [Op.gte]: since } }, raw: true }),
    db.VehicleTrip.findAll({ where: { tenant_id: tenantId, vehicle_id: ids, status: { [Op.in]: ['in_progress', 'completed'] }, actual_start: { [Op.gte]: addDays(today(), -90) } }, attributes: ['vehicle_id', 'actual_start', 'start_odometer', 'end_odometer', 'actual_end'], raw: true }),
    db.FleetLookup.findAll({ where: { tenant_id: tenantId, kind: 'doc_type' }, raw: true }),
  ]);
  const group = (rows, key) => rows.reduce((m, r) => { (m.get(r[key]) || m.set(r[key], []).get(r[key])).push(r); return m; }, new Map());
  const typeName = new Map(docTypes.map((t) => [t.value, t.name]));
  const docsBy = group(docs, 'vehicle_id');
  const plansBy = group(plans, 'vehicle_id');
  const fuelBy = group(fuel, 'vehicle_id');
  const tripsBy = group(trips, 'vehicle_id');
  const ctx = { ...empty, docTypes: typeName };
  vehicles.forEach((v) => {
    ctx.docs.set(v.id, currentDocs(docsBy.get(v.id) || []).map((d) => ({ ...d, typeName: typeName.get(d.doc_type) || d.doc_type })));
    const tvs = tripsBy.get(v.id) || [];
    const days = new Set(tvs.map((t) => new Date(t.actual_start).toISOString().slice(0, 10)));
    ctx.tripDays.set(v.id, days);
    const points = [
      ...(fuelBy.get(v.id) || []).map((f) => ({ date: String(f.fuel_date).slice(0, 10), odometer: f.odometer })),
      ...tvs.flatMap((t) => [
        { date: new Date(t.actual_start).toISOString().slice(0, 10), odometer: t.start_odometer },
        ...(t.actual_end ? [{ date: new Date(t.actual_end).toISOString().slice(0, 10), odometer: t.end_odometer }] : []),
      ]),
    ];
    ctx.points.set(v.id, points);
    const perDay = dailyKm(points);
    ctx.plans.set(v.id, (plansBy.get(v.id) || []).map((p) => ({ ...p, ...planStatus(p, v, perDay) })));
    ctx.fuel.set(v.id, analyseFuel(fuelBy.get(v.id) || [], v, days));
  });
  ctx.fuelLogs = fuelBy;
  return ctx;
};

/** Fuel warnings in the last 30 days that matter (low-severity notes are not counted). */
const recentAnomalies = (fuelAnalysis, logs) => {
  const cutoff = addDays(today(), -30);
  return (logs || []).filter((l) => String(l.fuel_date).slice(0, 10) >= cutoff && (fuelAnalysis.byId.get(l.id)?.flags || []).some((f) => f.severity !== 'low'));
};

const vehicleHealth = (v, ctx) => {
  const logs = ctx.fuelLogs?.get(v.id) || [];
  const fa = ctx.fuel.get(v.id);
  return healthFor({ vehicle: v, docs: ctx.docs.get(v.id) || [], plans: ctx.plans.get(v.id) || [], anomalies30: fa ? recentAnomalies(fa, logs).length : 0 });
};

module.exports = { KEY_DOCS, docState, currentDocs, dailyKm, planStatus, analyseFuel, healthFor, loadContext, recentAnomalies, vehicleHealth };
