/** Fleet dropdown values (vehicle types, fuel types, paper types, service types, cost categories). */
const { db } = require('./common');

const DEFAULTS = {
  vehicle_type: ['Pickup truck', 'Light truck (3 ton)', 'Medium truck (7 ton)', 'Heavy truck / trailer', 'Van', 'Forklift', 'Car', 'Other'],
  fuel_type: ['Diesel', 'Petrol', 'Electric', 'Hybrid', 'CNG'],
  doc_type: [
    ['Registration (Mulkiya)', 'registration'], ['Insurance', 'insurance'], ['RTA permit', 'rta_permit'],
    ['Waste transport permit', 'waste_permit'], ['Salik tag', 'salik'], ['Technical inspection', 'inspection'], ['Other', 'other'],
  ],
  service_type: ['Scheduled service', 'Repair', 'Tyres', 'Battery', 'Brakes', 'Accident repair', 'Inspection', 'Other'],
  cost_category: ['Traffic fine', 'Salik / toll', 'Parking', 'Insurance premium', 'Registration renewal', 'Wash and cleaning', 'Other'],
};

const slug = (s) => String(s).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

/** Adds the default values of any list that is still empty for this company. Safe to call often. */
const inflight = new Map();
const ensureDefaults = (tenantId) => {
  if (!inflight.has(tenantId)) inflight.set(tenantId, seedDefaults(tenantId).finally(() => inflight.delete(tenantId)));
  return inflight.get(tenantId);
};

const seedDefaults = async (tenantId) => {
  const have = await db.FleetLookup.findAll({ where: { tenant_id: tenantId }, attributes: ['kind'], group: ['kind'], raw: true });
  const seen = new Set(have.map((h) => h.kind));
  for (const [kind, list] of Object.entries(DEFAULTS)) {
    if (seen.has(kind)) continue;
    await db.FleetLookup.bulkCreate(list.map((item, i) => {
      const [name, value] = Array.isArray(item) ? item : [item, slug(item)];
      return { tenant_id: tenantId, kind, name, value, display_order: i + 1, is_active: true };
    }));
  }
};

/** Active values of every list, for the forms. */
const all = async (tenantId) => {
  await ensureDefaults(tenantId);
  const rows = await db.FleetLookup.findAll({ where: { tenant_id: tenantId, is_active: true }, order: [['display_order', 'ASC'], ['name', 'ASC']], raw: true });
  const out = {};
  Object.keys(DEFAULTS).forEach((k) => { out[k] = []; });
  rows.forEach((r) => { (out[r.kind] = out[r.kind] || []).push({ id: r.id, name: r.name, value: r.value }); });
  return out;
};

module.exports = { DEFAULTS, ensureDefaults, all };
