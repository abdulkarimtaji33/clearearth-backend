/**
 * Goods Received Note (GRN) service
 */
const db = require('../models');
const { applyDateOnlyColumnFilter, applyCreatedAtFilter } = require('../utils/dateRangeWhere');
const ApiError = require('../utils/apiError');
const notificationService = require('./notification.service');
const { Op } = db.Sequelize;

const DEFAULT_WAREHOUSE_ID = 1;
const GRN_STATUSES = ['new', 'submitted', 'approved'];

const grnIncludes = [
  { model: db.WorkOrder, as: 'workOrder', attributes: ['id', 'title', 'status'], required: false },
  {
    model: db.Deal,
    as: 'deal',
    attributes: ['id', 'deal_number', 'title', 'status', 'assigned_to', 'lead_id'],
    required: false,
    include: [
      {
        model: db.Lead,
        as: 'lead',
        attributes: ['id', 'lead_number', 'email', 'phone', 'company_id', 'contact_id'],
        required: false,
        include: [
          { model: db.Company, as: 'company', attributes: ['id', 'company_name'], required: false },
          { model: db.Contact, as: 'contact', attributes: ['id', 'first_name', 'last_name', 'email', 'phone'], required: false },
        ],
      },
      { model: db.Company, as: 'company', attributes: ['id', 'company_name'], required: false },
      { model: db.Contact, as: 'contact', attributes: ['id', 'first_name', 'last_name', 'email', 'phone'], required: false },
      {
        model: db.User,
        as: 'assignedUser',
        attributes: ['id', 'first_name', 'last_name', 'email', 'phone'],
        required: false,
      },
    ],
  },
  { model: db.StorageFacility, as: 'storageFacility', attributes: ['id', 'name'], required: false },
  { model: db.User, as: 'createdByUser', attributes: ['id', 'first_name', 'last_name'], required: false },
  { model: db.User, as: 'approvedByUser', attributes: ['id', 'first_name', 'last_name'], required: false },
  {
    model: db.GrnItem,
    as: 'items',
    separate: true,
    order: [['id', 'ASC']],
    include: [
      { model: db.MaterialType, as: 'materialType', required: false },
      { model: db.GrnImage, as: 'images', separate: true, order: [['id', 'ASC']] },
    ],
  },
];

/** GRN-1, GRN-2, ... (no year, no zero padding). */
async function nextGrnNumber(tenantId, transaction) {
  const [rows] = await db.sequelize.query(
    "SELECT MAX(CAST(SUBSTRING(grn_number, 5) AS UNSIGNED)) AS last FROM grns WHERE tenant_id = ? AND grn_number REGEXP '^GRN-[0-9]+$'",
    { replacements: [tenantId], transaction }
  );
  return `GRN-${(Number(rows?.[0]?.last) || 0) + 1}`;
}

async function incrementInventory(tenantId, materialTypeId, quantity, unitOfMeasure, transaction) {
  if (!materialTypeId || !quantity || parseFloat(quantity) <= 0) return;

  const qty = parseFloat(quantity);
  const uom = unitOfMeasure || 'kg';

  const existing = await db.Inventory.findOne({
    where: {
      tenant_id: tenantId,
      warehouse_id: DEFAULT_WAREHOUSE_ID,
      material_type_id: materialTypeId,
    },
    transaction,
  });

  if (existing) {
    await existing.update(
      {
        total_quantity: parseFloat(existing.total_quantity || 0) + qty,
        unit_of_measure: uom,
        last_updated: new Date(),
      },
      { transaction }
    );
  } else {
    await db.Inventory.create(
      {
        tenant_id: tenantId,
        warehouse_id: DEFAULT_WAREHOUSE_ID,
        material_type_id: materialTypeId,
        total_quantity: qty,
        unit_of_measure: uom,
        total_value: 0,
        last_updated: new Date(),
      },
      { transaction }
    );
  }
}

/**
 * Pickup / delivery date per deal: the date operations confirmed, else the date in the deal's pickup / delivery
 * request, else the date sales requested. Returns Map<dealId, 'YYYY-MM-DD'>.
 */
const pickupDatesByDeal = async (tenantId, dealIds) => {
  const ids = [...new Set((dealIds || []).filter(Boolean))];
  const out = new Map();
  if (!ids.length) return out;
  const attrs = ['id', 'deal_id', 'confirmed_pickup_date', 'requested_pickup_date'];
  const [qs, pos] = await Promise.all([
    db.Quotation.findAll({ where: { tenant_id: tenantId, deal_id: ids }, attributes: attrs, raw: true }),
    db.PurchaseOrder.findAll({ where: { tenant_id: tenantId, deal_id: ids }, attributes: attrs, raw: true }),
  ]);
  const dealOf = { quotation: new Map(qs.map((q) => [q.id, q.deal_id])), purchase_order: new Map(pos.map((p) => [p.id, p.deal_id])) };
  const reqs = await db.PickupRequest.findAll({
    where: {
      tenant_id: tenantId,
      [Op.or]: [
        ...(qs.length ? [{ source_type: 'quotation', source_id: qs.map((q) => q.id) }] : []),
        ...(pos.length ? [{ source_type: 'purchase_order', source_id: pos.map((p) => p.id) }] : []),
      ],
    },
    attributes: ['source_type', 'source_id', 'request_date'],
    raw: true,
  }).catch(() => []);
  const asDay = (v) => (v ? String(v).slice(0, 10) : null);
  const best = new Map(); // dealId -> { confirmed, request, requested }
  const slot = (id) => { if (!best.has(id)) best.set(id, {}); return best.get(id); };
  [...qs, ...pos].forEach((r) => {
    const s = slot(r.deal_id);
    s.confirmed = s.confirmed || asDay(r.confirmed_pickup_date);
    s.requested = s.requested || asDay(r.requested_pickup_date);
  });
  reqs.forEach((r) => {
    const d = dealOf[r.source_type]?.get(r.source_id);
    if (d) { const s = slot(d); s.request = s.request || asDay(r.request_date); }
  });
  best.forEach((s, id) => { const v = s.confirmed || s.request || s.requested; if (v) out.set(id, v); });
  return out;
};

/**
 * Users whose CRM data scope is "own" (sales) only see GRNs of deals assigned to them.
 * Returns an extra where clause for the grns table, or null when the user sees everything.
 */
const ownDealsClause = (tenantId, scope = {}) => {
  if (!scope || !scope.scopeUserId) return null;
  const t = db.sequelize.escape(tenantId);
  const u = db.sequelize.escape(scope.scopeUserId);
  const ownDeals = { deal_id: { [Op.in]: db.sequelize.literal(`(SELECT id FROM deals WHERE tenant_id = ${t} AND assigned_to = ${u})`) } };
  if (!scope.technicianId) return ownDeals;
  const tech = db.sequelize.escape(scope.technicianId);
  return {
    [Op.or]: [
      ownDeals,
      { id: { [Op.in]: db.sequelize.literal(`(SELECT grn_id FROM warehouse_batches WHERE tenant_id = ${t} AND handover_to = ${tech} AND grn_id IS NOT NULL)`) } },
      { id: { [Op.in]: db.sequelize.literal(`(SELECT grn_id FROM grn_items WHERE for_it_technician = 1)`) } },
    ],
  };
};

const listGrns = async (tenantId, filters = {}, scope = {}) => {
  const { offset, limit, search, status, workOrderId, dealId, dateFrom, dateTo, pickupFrom, pickupTo } = filters;
  const where = { tenant_id: tenantId };
  applyCreatedAtFilter(where, dateFrom, dateTo);
  if (pickupFrom || pickupTo) {
    const dealRows = await db.Grn.findAll({ where: { tenant_id: tenantId, deal_id: { [Op.ne]: null } }, attributes: ['deal_id'], group: ['deal_id'], raw: true });
    const dates = await pickupDatesByDeal(tenantId, dealRows.map((r) => r.deal_id));
    const inRange = [...dates.entries()]
      .filter(([, d]) => (!pickupFrom || d >= String(pickupFrom).slice(0, 10)) && (!pickupTo || d <= String(pickupTo).slice(0, 10)))
      .map(([id]) => id);
    where.deal_id = inRange.length ? { [Op.in]: inRange } : { [Op.in]: [0] };
  }
  if (status && GRN_STATUSES.includes(status)) where.status = status;
  if (workOrderId) where.work_order_id = workOrderId;
  if (dealId) where.deal_id = dealId;
  if (search) {
    const s = `%${String(search).trim()}%`;
    where[Op.or] = [
      { grn_number: { [Op.like]: s } },
      { notes: { [Op.like]: s } },
      { '$deal.deal_number$': { [Op.like]: s } },
      { '$deal.title$': { [Op.like]: s } },
    ];
  }

  const own = ownDealsClause(tenantId, scope);
  const { count, rows } = await db.Grn.findAndCountAll({
    where: own ? { [Op.and]: [where, own] } : where,
    include: grnIncludes,
    subQuery: false,
    offset,
    limit,
    order: [['id', 'DESC']],
    distinct: true,
  });

  const grns = rows.map((r) => r.get({ plain: true }));
  const dates = await pickupDatesByDeal(tenantId, grns.map((g) => g.deal_id));
  grns.forEach((g) => { g.pickup_delivery_date = dates.get(g.deal_id) || null; });
  return { grns, total: count };
};

/**
 * Flat inventory list: every GrnItem across every GRN, each row carrying its
 * parent GRN (number, status) and the GRN's deal (number, title, company) so
 * the frontend can link straight through to either. Filterable by GRN number
 * (exact or partial), item name, material type, and GRN status.
 */
const listInventoryItems = async (tenantId, filters = {}, scope = {}) => {
  const { offset, limit, search, grnNumber, materialTypeId, status, dealId, dateFrom, dateTo } = filters;

  let grnWhere = { tenant_id: tenantId };
  applyCreatedAtFilter(grnWhere, dateFrom, dateTo);
  if (status && GRN_STATUSES.includes(status)) grnWhere.status = status;
  if (grnNumber) grnWhere.grn_number = { [Op.like]: `%${String(grnNumber).trim()}%` };
  if (dealId) grnWhere.deal_id = dealId;
  const ownItems = ownDealsClause(tenantId, scope);
  if (ownItems) grnWhere = { [Op.and]: [grnWhere, ownItems] };

  const itemWhere = {};
  if (materialTypeId) itemWhere.material_type_id = materialTypeId;
  if (search) {
    const s = `%${String(search).trim()}%`;
    itemWhere[Op.or] = [
      { item_name: { [Op.like]: s } },
      { make: { [Op.like]: s } },
      { model: { [Op.like]: s } },
      { serial_number: { [Op.like]: s } },
    ];
  }

  const { count, rows } = await db.GrnItem.findAndCountAll({
    where: itemWhere,
    include: [
      {
        model: db.Grn,
        as: 'grn',
        where: grnWhere,
        required: true,
        attributes: ['id', 'grn_number', 'status', 'work_order_id', 'deal_id', 'created_at'],
        include: [
          { model: db.Deal, as: 'deal', attributes: ['id', 'deal_number', 'title', 'company_id'], required: false,
            include: [{ model: db.Company, as: 'company', attributes: ['id', 'company_name'], required: false }] },
          { model: db.WorkOrder, as: 'workOrder', attributes: ['id', 'title'], required: false },
        ],
      },
      { model: db.MaterialType, as: 'materialType', attributes: ['id', 'display_name', 'value'], required: false },
      { model: db.GrnImage, as: 'images', required: false, separate: true },
    ],
    offset,
    limit,
    order: [['id', 'DESC']],
    distinct: true,
  });

  // Quantity across every matching row (not just this page), one total per unit of measure.
  const sums = await db.GrnItem.findAll({
    where: itemWhere,
    include: [{ model: db.Grn, as: 'grn', where: grnWhere, required: true, attributes: [] }],
    attributes: ['unit_of_measure', [db.sequelize.fn('SUM', db.sequelize.col('GrnItem.quantity')), 'qty']],
    group: ['GrnItem.unit_of_measure'],
    raw: true,
  });
  const totals = sums.map((s) => ({ unit: s.unit_of_measure || '', quantity: Number(s.qty) || 0 })).filter((s) => s.quantity > 0);

  return { items: rows.map((r) => r.get({ plain: true })), total: count, totals };
};

/** Stock on hand: aggregated inventory rows (populated on GRN approval). */
const getStockOnHand = async (tenantId) => {
  const rows = await db.Inventory.findAll({
    where: { tenant_id: tenantId },
    include: [{ model: db.MaterialType, as: 'materialType', attributes: ['id', 'display_name', 'value'], required: false }],
    order: [['last_updated', 'DESC']],
  });
  return rows.map((r) => {
    const p = r.get({ plain: true });
    return {
      id: p.id,
      materialTypeId: p.material_type_id,
      materialType: p.materialType ? { id: p.materialType.id, displayName: p.materialType.display_name, value: p.materialType.value } : null,
      totalQuantity: p.total_quantity != null ? parseFloat(p.total_quantity) : 0,
      unitOfMeasure: p.unit_of_measure,
      lastUpdated: p.last_updated,
    };
  });
};

const getById = async (tenantId, id, scope = {}) => {
  const own = ownDealsClause(tenantId, scope);
  const row = await db.Grn.findOne({
    where: own ? { [Op.and]: [{ id, tenant_id: tenantId }, own] } : { id, tenant_id: tenantId },
    include: grnIncludes,
  });
  if (!row) throw ApiError.notFound('GRN not found');
  const plain = row.get({ plain: true });

  // Enrich with invoice chain via a separate query to avoid complex nested JOIN issues
  if (plain.deal?.id) {
    try {
      const proformas = await db.ProformaInvoice.findAll({
        where: { deal_id: plain.deal.id },
        attributes: ['id', 'proforma_number'],
        include: [
          {
            model: db.TaxInvoice,
            as: 'taxInvoice',
            attributes: ['id', 'tax_invoice_number', 'payment_status', 'total'],
            required: false,
          },
        ],
        order: [['id', 'DESC']],
      });
      plain.deal.proformaInvoices = proformas.map((p) => p.get({ plain: true }));
    } catch (_) {
      plain.deal.proformaInvoices = [];
    }
  }

  return plain;
};

async function createItemWithImages(grnId, item, transaction) {
  const unitsVal = item.units ?? item.units_count;
  const parsedUnits = unitsVal != null && String(unitsVal).trim() !== ''
    ? parseInt(unitsVal, 10)
    : null;
  const row = await db.GrnItem.create(
    {
      grn_id: grnId,
      item_name: item.itemName || item.item_name || 'Item',
      material_type_id: item.materialTypeId || item.material_type_id || null,
      quantity: parseFloat(item.quantity) || 0,
      unit_of_measure: item.unitOfMeasure || item.unit_of_measure || 'kg',
      make: item.make?.toString().trim() || null,
      model: item.model?.toString().trim() || null,
      serial_number: item.serialNumber || item.serial_number?.toString().trim() || null,
      units: Number.isFinite(parsedUnits) ? parsedUnits : null,
      for_it_technician: item.forItTechnician === true || item.forItTechnician === 'true' || item.for_it_technician === true,
      notes: item.notes || null,
    },
    { transaction }
  );
  const images = item.images || [];
  if (Array.isArray(images) && images.length) {
    await db.GrnImage.bulkCreate(
      images.map((img) => ({
        grn_item_id: row.id,
        image_url: img.imageUrl || img.image_url,
        original_name: img.originalName || img.original_name || null,
      })),
      { transaction }
    );
  }
  return row;
}

/** Facility + driver comment fields from a request body (camelCase or snake_case), merged over the current GRN. */
async function resolveFacilityFields(tenantId, body, current) {
  const pick = (a, b, cur, dflt) => (body[a] !== undefined ? body[a] : body[b] !== undefined ? body[b] : (current ? current[b] : dflt));
  const without = Boolean(pick('disposedWithoutFacility', 'disposed_without_facility', null, false));
  let facilityId = pick('storageFacilityId', 'storage_facility_id', null, null) || null;
  if (without) facilityId = null;
  if (facilityId) {
    const f = await db.StorageFacility.findOne({ where: { id: facilityId, tenant_id: tenantId, is_active: true } });
    if (!f) throw ApiError.badRequest('Invalid storage facility');
  }
  const comment = pick('driverComment', 'driver_comment', null, null);
  return {
    storage_facility_id: facilityId,
    disposed_without_facility: without,
    driver_comment: comment == null ? null : String(comment).trim() || null,
  };
}

const listFacilities = (tenantId) => db.StorageFacility.findAll({ where: { tenant_id: tenantId, is_active: true }, order: [['name', 'ASC']] });

const createFacility = async (tenantId, name) => {
  const clean = String(name || '').trim();
  if (!clean) throw ApiError.badRequest('Enter the facility name');
  const [row] = await db.StorageFacility.findOrCreate({ where: { tenant_id: tenantId, name: clean }, defaults: { is_active: true } });
  if (!row.is_active) await row.update({ is_active: true });
  return row;
};

const updateFacility = async (tenantId, id, name) => {
  const clean = String(name || '').trim().slice(0, 100);
  if (!clean) throw ApiError.badRequest('Enter the facility name');
  const row = await db.StorageFacility.findOne({ where: { id, tenant_id: tenantId, is_active: true } });
  if (!row) throw ApiError.notFound('Storage facility not found');
  const dup = await db.StorageFacility.findOne({ where: { tenant_id: tenantId, name: clean, id: { [Op.ne]: row.id } } });
  if (dup) throw ApiError.badRequest(dup.is_active ? 'A facility with this name already exists' : 'A deleted facility has this name; add it again instead');
  const before = row.name;
  await db.sequelize.transaction(async (t) => {
    await row.update({ name: clean }, { transaction: t });
    // Material tracking stores the location as text, so it follows the new name.
    await db.WarehouseBatch.update({ location: clean }, { where: { tenant_id: tenantId, location: before }, transaction: t });
  });
  return row;
};

/** Hidden from the dropdowns; records that already point at it keep showing its name. */
const deleteFacility = async (tenantId, id) => {
  const row = await db.StorageFacility.findOne({ where: { id, tenant_id: tenantId } });
  if (!row) throw ApiError.notFound('Storage facility not found');
  await row.update({ is_active: false });
  return { id: row.id };
};

const createGrn = async (tenantId, userId, body) => {
  const { workOrderId, notes, items = [] } = body;
  const facilityFields = await resolveFacilityFields(tenantId, body, null);

  if (!workOrderId) {
    throw ApiError.badRequest('GRN must be created from a completed work order');
  }

  const wo = await db.WorkOrder.findOne({ where: { id: workOrderId, tenant_id: tenantId } });
  if (!wo) throw ApiError.notFound('Work order not found');
  if (wo.status !== 'completed') {
    throw ApiError.badRequest('GRN can only be created for completed work orders');
  }

  const existingGrn = await db.Grn.findOne({
    where: { tenant_id: tenantId, work_order_id: workOrderId },
  });
  if (existingGrn) {
    throw ApiError.conflict('A GRN already exists for this work order');
  }

  const resolvedDealId = wo.deal_id || null;
  const t = await db.sequelize.transaction();
  try {
    const grnNumber = await nextGrnNumber(tenantId, t);
    const grn = await db.Grn.create(
      {
        tenant_id: tenantId,
        grn_number: grnNumber,
        work_order_id: workOrderId || null,
        deal_id: resolvedDealId,
        status: 'new',
        notes: notes || null,
        ...facilityFields,
        created_by: userId,
      },
      { transaction: t }
    );

    if (Array.isArray(items) && items.length) {
      for (const it of items) {
        await createItemWithImages(grn.id, it, t);
      }
    }

    await t.commit();
    return getById(tenantId, grn.id);
  } catch (e) {
    await t.rollback();
    throw e;
  }
};

const updateGrn = async (tenantId, id, body, actorUser) => {
  const grn = await db.Grn.findOne({ where: { id, tenant_id: tenantId } });
  if (!grn) throw ApiError.notFound('GRN not found');
  if (grn.status === 'approved') throw ApiError.badRequest('Approved GRN cannot be edited');

  const prevStatus = grn.status;
  const nextStatus = body.status && GRN_STATUSES.includes(body.status) ? body.status : grn.status;
  const facilityFields = await resolveFacilityFields(tenantId, body, grn);
  if (nextStatus === 'submitted' && prevStatus !== 'submitted') {
    // The pickup note must say where the goods are stored; if they never reached the facility, the driver says why.
    if (!facilityFields.storage_facility_id && !facilityFields.disposed_without_facility) {
      throw ApiError.badRequest('Select the storage facility (Sajha, DIC B03, DIC H09 ...) before submitting, or tick "Disposed without coming to the facility"');
    }
    if (facilityFields.disposed_without_facility && !String(facilityFields.driver_comment || '').trim()) {
      throw ApiError.badRequest('Add a driver comment explaining why the waste did not come to the facility');
    }
  }

  const t = await db.sequelize.transaction();
  try {
    await grn.update(
      {
        notes: body.notes !== undefined ? body.notes : grn.notes,
        status: nextStatus,
        ...facilityFields,
      },
      { transaction: t }
    );

    if (Array.isArray(body.items)) {
      await db.GrnItem.destroy({ where: { grn_id: id }, transaction: t });
      for (const it of body.items) {
        await createItemWithImages(id, it, t);
      }
    }

    await t.commit();
  } catch (e) {
    await t.rollback();
    throw e;
  }

  const updated = await getById(tenantId, id);

  // Sales should hear about it the moment Operations submits the GRN.
  if (nextStatus === 'submitted' && prevStatus !== 'submitted') {
    notificationService.notifyGrnSubmitted(tenantId, updated, updated.deal?.assigned_to, actorUser).catch(() => {});
  }

  return updated;
};

const addItemImages = async (tenantId, grnId, itemId, images) => {
  const grn = await db.Grn.findOne({ where: { id: grnId, tenant_id: tenantId } });
  if (!grn) throw ApiError.notFound('GRN not found');
  if (grn.status === 'approved') throw ApiError.badRequest('Cannot add images to approved GRN');

  const item = await db.GrnItem.findOne({ where: { id: itemId, grn_id: grnId } });
  if (!item) throw ApiError.notFound('GRN line item not found');

  if (!Array.isArray(images) || !images.length) throw ApiError.badRequest('No images provided');

  await db.GrnImage.bulkCreate(
    images.map((img) => ({
      grn_item_id: itemId,
      image_url: img.imageUrl || img.image_url,
      original_name: img.originalName || img.original_name || null,
    }))
  );

  return getById(tenantId, grnId);
};

const approveGrn = async (tenantId, id, userId) => {
  const grn = await db.Grn.findOne({
    where: { id, tenant_id: tenantId },
    include: [{ model: db.GrnItem, as: 'items' }],
  });
  if (!grn) throw ApiError.notFound('GRN not found');
  if (grn.status === 'approved') throw ApiError.badRequest('GRN already approved');
  if (!grn.items?.length) throw ApiError.badRequest('GRN must have at least one item');

  const t = await db.sequelize.transaction();
  try {
    for (const item of grn.items) {
      if (item.material_type_id) {
        await incrementInventory(
          tenantId,
          item.material_type_id,
          item.quantity,
          item.unit_of_measure,
          t
        );
      }
    }

    await grn.update(
      {
        status: 'approved',
        approved_by: userId,
        approved_at: new Date(),
      },
      { transaction: t }
    );

    await t.commit();

    try {
      await require('./warehouse.service').createForGrn(tenantId, grn.id, userId);
    } catch (e) {
      console.warn('[Warehouse] batch creation on GRN approval skipped:', e.message);
    }

    if (grn.deal_id) {
      try {
        const certificateService = require('./certificate.service');
        await certificateService.autoCreateFromDeal(tenantId, userId, grn.deal_id);
      } catch (e) {
        console.warn('[Certificate] auto-create on GRN approval skipped:', e.message);
      }
    }

    return getById(tenantId, id);
  } catch (e) {
    await t.rollback();
    throw e;
  }
};

const ensureGrnForWorkOrder = async (tenantId, workOrderId, userId = null) => {
  const existing = await db.Grn.findOne({
    where: { tenant_id: tenantId, work_order_id: workOrderId },
  });
  if (existing) return getById(tenantId, existing.id);

  const wo = await db.WorkOrder.findOne({ where: { id: workOrderId, tenant_id: tenantId } });
  if (!wo || wo.status !== 'completed') return null;

  return createGrn(tenantId, userId, { workOrderId, notes: null, items: [] });
};

module.exports = {
  updateFacility,
  deleteFacility,
  listFacilities,
  createFacility,
  listGrns,
  listInventoryItems,
  getStockOnHand,
  getById,
  createGrn,
  updateGrn,
  addItemImages,
  approveGrn,
  ensureGrnForWorkOrder,
};
