/**
 * Dropdown administration: one place to add, rename, reorder and hide/show the values of every managed dropdown.
 * Values are never deleted: hiding a value removes it from the dropdowns while records that already use it keep working.
 */
const { Op } = require('sequelize');
const db = require('../models');
const ApiError = require('../utils/apiError');
const { asyncHandler } = require('../middlewares/errorHandler');

/**
 * The registry. Shared lists (same for every company) use display_name / value / display_order; per-company lists use name.
 *  group      : section on the screen
 *  workflow   : values the system logic depends on (renaming is safe, hiding or adding needs care) -> warning on screen
 */
const REGISTRY = [
  // Sales & CRM
  { key: 'lead_sources', label: 'Lead sources', group: 'Sales & CRM', model: 'LeadSource', description: 'Where a lead came from' },
  { key: 'service_interests', label: 'Service interests', group: 'Sales & CRM', model: 'ServiceInterest', description: 'Services a lead or client is interested in' },
  { key: 'industry_types', label: 'Industry types', group: 'Sales & CRM', model: 'IndustryType', description: 'Industry of a client or vendor' },
  { key: 'designations', label: 'Designations', group: 'Sales & CRM', model: 'Designation', description: 'Job titles of contacts' },
  { key: 'contact_roles', label: 'Contact roles', group: 'Sales & CRM', model: 'ContactRole', description: 'Role a contact plays at a client or vendor' },
  { key: 'deal_status', label: 'Deal statuses', group: 'Sales & CRM', model: 'DealStatus', workflow: true, description: 'Stages of a deal' },
  { key: 'quotation_status', label: 'Quotation statuses', group: 'Sales & CRM', model: 'QuotationStatus', workflow: true, description: 'Stages of a quotation' },
  { key: 'purchase_order_status', label: 'Purchase order statuses', group: 'Sales & CRM', model: 'PurchaseOrderStatus', workflow: true, description: 'Stages of a purchase order' },
  // Products & materials
  { key: 'material_types', label: 'Material types', group: 'Products & materials', model: 'MaterialType', description: 'Type of material on GRNs, inspections and filters' },
  { key: 'product_categories', label: 'Product categories', group: 'Products & materials', model: 'ProductCategory', description: 'Categories in the products & services catalog' },
  { key: 'units_of_measure', label: 'Units of measure', group: 'Products & materials', model: 'UnitOfMeasure', description: 'Kilograms, pieces, tons and so on' },
  // Operations
  { key: 'storage_facilities', label: 'Storage facilities', group: 'Operations', model: 'StorageFacility', tenant: true, nameField: 'name', description: 'Warehouses and storage locations' },
  { key: 'work_types', label: 'Work types', group: 'Operations', model: 'WorkType', tenant: true, nameField: 'name', orderField: 'display_order', description: 'Types of work on work orders' },
  { key: 'document_types', label: 'Document types', group: 'Operations', model: 'DocumentType', tenant: true, tenantOrShared: true, nameField: 'name', description: 'Kinds of documents that can be attached' },
  // Fleet
  ...[['fleet_vehicle_types', 'Vehicle types', 'vehicle_type', 'Kinds of vehicle in the fleet'], ['fleet_fuel_types', 'Fuel types', 'fuel_type', 'Fuel a vehicle runs on'], ['fleet_doc_types', 'Vehicle paper types', 'doc_type', 'Papers kept for each vehicle (registration, insurance, permits)'], ['fleet_service_types', 'Service types', 'service_type', 'Kinds of service and repair'], ['fleet_cost_categories', 'Other fleet costs', 'cost_category', 'Fines, Salik, parking and other vehicle costs']]
    .map(([key, label, kind, description]) => ({ key, label, group: 'Fleet', model: 'FleetLookup', tenant: true, nameField: 'name', fixed: { kind }, description })),
  // Accounts
  { key: 'expense_categories', label: 'Expense categories', group: 'Accounts', model: 'ExpenseCategory', tenant: true, nameField: 'name', valueField: 'value', orderField: 'display_order', description: 'Categories for expenses' },
  { key: 'payment_status', label: 'Payment statuses', group: 'Accounts', model: 'PaymentStatus', workflow: true, description: 'Payment states' },
  // General
  { key: 'countries', label: 'Countries', group: 'General', model: 'Country', description: 'Countries available in forms' },
  { key: 'uae_cities', label: 'UAE cities', group: 'General', model: 'UaeCity', description: 'Cities in the UAE' },
  { key: 'status', label: 'General statuses', group: 'General', model: 'Status', workflow: true, description: 'Active / inactive style statuses' },
].map((r) => ({ nameField: 'display_name', valueField: 'value', orderField: 'display_order', ...r }));

const find = (key) => {
  const reg = REGISTRY.find((r) => r.key === key);
  if (!reg) throw ApiError.notFound('Unknown dropdown');
  const Model = db[reg.model];
  if (!Model) throw ApiError.notFound('Unknown dropdown');
  return { reg, Model };
};

/** Rows of this list that belong to the user's company (shared lists have no company). */
const scopeWhere = (reg, req) => {
  if (!reg.tenant) return {};
  const base = reg.tenantOrShared ? { [Op.or]: [{ tenant_id: req.tenant.id }, { tenant_id: null }] } : { tenant_id: req.tenant.id };
  return { ...base, ...(reg.fixed || {}) };
};

const slug = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

const project = (reg, row) => ({
  id: row.id,
  label: row[reg.nameField],
  value: reg.valueField ? row[reg.valueField] : null,
  order: reg.orderField ? row[reg.orderField] : null,
  active: row.is_active !== false,
});

const sortRows = (reg, rows) => rows.sort((a, b) => {
  if (reg.orderField) {
    const d = (Number(a[reg.orderField]) || 0) - (Number(b[reg.orderField]) || 0);
    if (d) return d;
  }
  return String(a[reg.nameField]).localeCompare(String(b[reg.nameField]));
});

/** Every managed dropdown with how many values it has. */
exports.listCategories = asyncHandler(async (req, res) => {
  await require('../services/fleet/lookup.service').ensureDefaults(req.tenant.id);
  const out = [];
  for (const reg of REGISTRY) {
    const Model = db[reg.model];
    if (!Model) continue;
    const rows = await Model.findAll({ where: scopeWhere(reg, req), attributes: ['id', 'is_active'], raw: true });
    out.push({
      key: reg.key, label: reg.label, group: reg.group, description: reg.description, workflow: Boolean(reg.workflow),
      reorderable: Boolean(reg.orderField), hasCode: Boolean(reg.valueField),
      total: rows.length, active: rows.filter((r) => r.is_active !== false && r.is_active !== 0).length,
    });
  }
  res.json({ success: true, data: out });
});

/** All values of one dropdown, hidden ones included. */
exports.listValues = asyncHandler(async (req, res) => {
  const { reg, Model } = find(req.params.key);
  const rows = sortRows(reg, (await Model.findAll({ where: scopeWhere(reg, req) })).map((r) => r.get({ plain: true })));
  res.json({ success: true, data: rows.map((r) => project(reg, r)) });
});

const assertUnique = async (reg, Model, req, label, exceptId = null) => {
  const rows = await Model.findAll({ where: scopeWhere(reg, req), attributes: ['id', reg.nameField], raw: true });
  const dup = rows.find((r) => r.id !== Number(exceptId) && String(r[reg.nameField]).trim().toLowerCase() === label.toLowerCase());
  if (dup) throw ApiError.conflict(`"${dup[reg.nameField]}" already exists in ${reg.label.toLowerCase()}`);
};

const cleanLabel = (raw) => {
  const label = String(raw || '').trim().replace(/\s+/g, ' ');
  if (!label) throw ApiError.badRequest('Enter a name');
  if (label.length > 100) throw ApiError.badRequest('The name is too long (100 characters at most)');
  return label;
};

exports.addValue = asyncHandler(async (req, res) => {
  const { reg, Model } = find(req.params.key);
  const label = cleanLabel(req.body?.label);
  await assertUnique(reg, Model, req, label);

  const data = { [reg.nameField]: label, is_active: true, ...(reg.fixed || {}) };
  if (reg.tenant) data.tenant_id = req.tenant.id;
  if (reg.orderField) {
    const max = Number(await Model.max(reg.orderField, { where: scopeWhere(reg, req) })) || 0;
    data[reg.orderField] = max + 1;
  }
  if (reg.valueField) {
    const existing = new Set((await Model.findAll({ where: scopeWhere(reg, req), attributes: [reg.valueField], raw: true })).map((r) => r[reg.valueField]));
    const base = slug(label) || `value_${Date.now()}`;
    let v = base;
    for (let n = 2; existing.has(v); n += 1) v = `${base}_${n}`;
    data[reg.valueField] = v;
  }
  const created = (await Model.create(data)).get({ plain: true });
  res.status(201).json({ success: true, message: 'Added', data: project(reg, created) });
});

/** Rename and / or show-hide one value. The code (value) never changes, so existing records keep working. */
exports.updateValue = asyncHandler(async (req, res) => {
  const { reg, Model } = find(req.params.key);
  const row = await Model.findOne({ where: { id: req.params.id, ...scopeWhere(reg, req) } });
  if (!row) throw ApiError.notFound('Value not found');
  const patch = {};
  if (req.body?.label !== undefined) {
    const label = cleanLabel(req.body.label);
    await assertUnique(reg, Model, req, label, row.id);
    patch[reg.nameField] = label;
  }
  if (req.body?.active !== undefined) patch.is_active = Boolean(req.body.active);
  if (!Object.keys(patch).length) throw ApiError.badRequest('Nothing to change');
  await row.update(patch);
  res.json({ success: true, message: 'Saved', data: project(reg, row.get({ plain: true })) });
});

/** Saves a new order: body { ids: [..] } in the order they should appear. */
exports.reorder = asyncHandler(async (req, res) => {
  const { reg, Model } = find(req.params.key);
  if (!reg.orderField) throw ApiError.badRequest('This list is sorted by name and cannot be reordered');
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
  if (!ids.length) throw ApiError.badRequest('Nothing to reorder');
  const rows = await Model.findAll({ where: { id: ids, ...scopeWhere(reg, req) } });
  const byId = new Map(rows.map((r) => [r.id, r]));
  await db.sequelize.transaction(async (t) => {
    for (let i = 0; i < ids.length; i += 1) {
      const r = byId.get(ids[i]);
      if (r) await r.update({ [reg.orderField]: i + 1 }, { transaction: t });
    }
  });
  res.json({ success: true, message: 'Order saved' });
});
