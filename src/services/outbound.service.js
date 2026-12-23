/**
 * Outbound service.
 *
 * Outbound entries are created by hand from warehouse batches (any mix of item batches / split groups), so one GRN
 * can leave in several parts to different people at different times.
 *   outbound type  disposed | sale | free_service
 *   sale           -> gatepass for a client (company), vehicle, person in charge, description, price per unit
 *   disposed       -> gatepass for a vendor (supplier), same details
 *   free_service   -> handled as a disposal: vendor + same details
 * Saving a valid type creates the gatepass, marks the entry Completed, and marks the material sold / disposed.
 * Sales request a delivery date; operations confirm it or ask for another one (same flow as pickup dates).
 */
const db = require('../models');
const ApiError = require('../utils/apiError');
const warehouse = require('./warehouse.service');
const assetService = require('./asset.service');
const { Op } = db.Sequelize;

const TYPES = ['disposed', 'sale', 'free_service'];
const STATUSES = ['pending_outbound', 'completed'];
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const includes = [
  {
    model: db.Grn, as: 'grn', attributes: ['id', 'grn_number', 'status', 'storage_facility_id', 'driver_comment', 'disposed_without_facility'], required: false,
    include: [{ model: db.StorageFacility, as: 'storageFacility', attributes: ['id', 'name'], required: false }],
  },
  {
    model: db.Deal, as: 'deal', attributes: ['id', 'deal_number', 'title', 'deal_type', 'assigned_to'], required: false,
    include: [
      { model: db.Company, as: 'company', attributes: ['id', 'company_name'], required: false },
      { model: db.Lead, as: 'lead', attributes: ['id', 'lead_number', 'company_id'], required: false, include: [{ model: db.Company, as: 'company', attributes: ['id', 'company_name'], required: false }] },
      { model: db.User, as: 'assignedUser', attributes: ['id', 'first_name', 'last_name'], required: false },
    ],
  },
  { model: db.WorkOrder, as: 'workOrder', attributes: ['id', 'title', 'status'], required: false },
  { model: db.Company, as: 'company', attributes: ['id', 'company_name'], required: false },
  { model: db.Supplier, as: 'supplier', attributes: ['id', 'company_name'], required: false },
  {
    model: db.OutboundItem, as: 'items', separate: true, order: [['id', 'ASC']],
    include: [
      { model: db.MaterialType, as: 'materialType', required: false },
      {
        model: db.WarehouseBatch, as: 'batch', attributes: ['id', 'batch_code', 'status', 'handling_category', 'customer_name'], required: false,
        // Each line shows where its own material came from (lines can come from different GRNs).
        include: [
          warehouse.tagInclude,
          { model: db.Grn, as: 'grn', attributes: ['id', 'grn_number', 'work_order_id', 'disposed_without_facility'], required: false, include: [{ model: db.StorageFacility, as: 'storageFacility', attributes: ['id', 'name'], required: false }] },
          { model: db.Deal, as: 'deal', attributes: ['id', 'deal_number', 'title'], required: false },
        ],
      },
    ],
  },
];

/** OUT-1, OUT-2 ... and GP-1, GP-2 ... (no year, no zero padding). */
async function nextInSeries(tenantId, column, prefix, transaction) {
  const [rows] = await db.sequelize.query(
    `SELECT MAX(CAST(SUBSTRING(${column}, ${prefix.length + 1}) AS UNSIGNED)) AS last FROM outbounds WHERE tenant_id = ? AND ${column} REGEXP '^${prefix}[0-9]+$'`,
    { replacements: [tenantId], transaction }
  );
  return `${prefix}${(Number(rows?.[0]?.last) || 0) + 1}`;
}
const nextNumber = (tenantId, transaction) => nextInSeries(tenantId, 'outbound_number', 'OUT-', transaction);
const nextGatepassNumber = (tenantId, transaction) => nextInSeries(tenantId, 'gatepass_number', 'GP-', transaction);

async function addEvent(outboundId, userId, action, detail, transaction) {
  await db.OutboundEvent.create({ outbound_id: outboundId, user_id: userId || null, action, detail: detail || null }, { transaction });
}

/** Quantity of each batch already put on outbound entries whose gatepass is not issued yet. */
async function reservedByBatch(tenantId, excludeOutboundId = null, transaction = null) {
  const [rows] = await db.sequelize.query(
    `SELECT i.warehouse_batch_id AS id, SUM(i.quantity) AS qty
       FROM outbound_items i JOIN outbounds o ON o.id = i.outbound_id
      WHERE o.tenant_id = ? AND o.status = 'pending_outbound' AND i.warehouse_batch_id IS NOT NULL AND o.id <> ?
      GROUP BY i.warehouse_batch_id`,
    { replacements: [tenantId, excludeOutboundId || 0], transaction }
  );
  return new Map(rows.map((r) => [r.id, Number(r.qty)]));
}

/** Batches / split groups that still have material to send out. Blocked ones are listed with the reason. */
async function availableBatches(tenantId, { search, excludeOutboundId } = {}) {
  const all = await db.WarehouseBatch.findAll({
    where: { tenant_id: tenantId },
    include: [warehouse.tagInclude, { model: db.Grn, as: 'grn', attributes: ['id', 'grn_number'], required: false }, { model: db.Deal, as: 'deal', attributes: ['id', 'deal_number', 'deal_type'], required: false }],
    order: [['id', 'DESC']],
  });
  const childQty = new Map();
  all.forEach((b) => { if (b.parent_batch_id) childQty.set(b.parent_batch_id, (childQty.get(b.parent_batch_id) || 0) + Number(b.quantity)); });
  const reserved = await reservedByBatch(tenantId, excludeOutboundId);
  const term = String(search || '').trim().toLowerCase();
  const itemIds = [...new Set(all.map((b) => b.grn_item_id).filter(Boolean))];
  const itemRows = itemIds.length ? await db.GrnItem.findAll({ where: { id: itemIds }, attributes: ['id', 'material_type_id'], include: [{ model: db.MaterialType, as: 'materialType', attributes: ['value', 'display_name'], required: false }], raw: false }) : [];
  const electronicItem = new Set(itemRows.filter((i) => [i.materialType?.value, i.materialType?.display_name].some((v) => String(v || '').trim().toLowerCase() === 'electronic')).map((i) => i.id));
  return all.map((row) => {
    const b = warehouse.decorate(row);
    const available = round2(Number(b.quantity) - (childQty.get(b.id) || 0) - (reserved.get(b.id) || 0));
    return {
      id: b.id, batch_code: b.batch_code, item_name: b.item_name, unit_of_measure: b.unit_of_measure, available,
      status: b.status, status_label: b.status_label, location: b.location, customer_name: b.customer_name,
      category: warehouse.CATEGORIES[b.handling_category]?.label || null,
      tags: (b.tags || []).map((t) => t.name),
      grn: b.grn ? { id: b.grn.id, grn_number: b.grn.grn_number } : null, deal: b.deal ? { id: b.deal.id, deal_number: b.deal.deal_number } : null,
      grn_number: b.grn?.grn_number || null, deal_number: b.deal?.deal_number || null, deal_type: b.deal?.deal_type || null,
      blocked_reason: warehouse.leaveBlocker(b),
      sell_as_assets: electronicItem.has(row.grn_item_id),
    };
  }).filter((b) => b.available > 0.0001 && !['sold', 'transferred', 'disposed'].includes(b.status))
    .filter((b) => !term || [b.batch_code, b.item_name, b.customer_name, b.grn_number, b.category, b.location, ...b.tags].some((v) => String(v || '').toLowerCase().includes(term)));
}

/** Electronic material is sold one unit at a time, as registered assets graded A-C; it cannot go out on a sale as plain stock. */
const ELECTRONIC_MSG = (name) => `${name}: electronic items are sold as assets. Ask the IT Technician to register each unit as an asset (grade A, B or C), then add the assets here.`;
async function isElectronic(materialTypeId, transaction) {
  if (!materialTypeId) return false;
  const mt = await db.MaterialType.findByPk(materialTypeId, { attributes: ['value', 'display_name'], transaction });
  return Boolean(mt) && [mt.value, mt.display_name].some((v) => String(v || '').trim().toLowerCase() === 'electronic');
}

/** Replaces the lines of a draft entry. Each line takes a quantity from one warehouse batch, or is one registered asset. */
async function setLines(tenantId, outbound, lines, transaction, type = null) {
  const list = Array.isArray(lines) ? lines : [];
  const reserved = await reservedByBatch(tenantId, outbound.id, transaction);
  const used = new Map();
  const rows = [];
  const assetsSeen = new Set();
  for (const line of list) {
    const assetId = Number(line.assetId || line.asset_id) || null;
    let asset = null;
    if (assetId) {
      if (type && type !== 'sale') throw ApiError.badRequest('Assets can only be sold on a sale outbound');
      asset = await db.Asset.findOne({ where: { id: assetId, tenant_id: tenantId }, transaction });
      if (!asset) throw ApiError.badRequest('Asset not found');
      const why = assetService.saleBlocker(asset);
      if (why) throw ApiError.badRequest(`${asset.asset_code}: ${why}`);
      if (assetsSeen.has(assetId)) throw ApiError.badRequest(`${asset.asset_code} is listed twice`);
      assetsSeen.add(assetId);
      const [[onOther]] = await db.sequelize.query(
        "SELECT COUNT(*) AS n FROM outbound_items i JOIN outbounds o ON o.id = i.outbound_id WHERE i.asset_id = ? AND o.status = 'pending_outbound' AND o.id <> ?",
        { replacements: [assetId, outbound.id], transaction }
      );
      if (Number(onOther.n)) throw ApiError.badRequest(`${asset.asset_code} is already on another open outbound`);
    }
    const batchId = asset ? asset.warehouse_batch_id : Number(line.batchId || line.warehouse_batch_id);
    if (!batchId) throw ApiError.badRequest('Every line must come from a warehouse batch');
    const batch = await db.WarehouseBatch.findOne({ where: { id: batchId, tenant_id: tenantId }, include: [warehouse.tagInclude], transaction });
    if (!batch) throw ApiError.badRequest('Batch not found');
    const blocker = warehouse.leaveBlocker(warehouse.decorate(batch));
    if (blocker) throw ApiError.badRequest(`${batch.batch_code}: ${blocker}`);
    const qty = asset ? 1 : Number(line.quantity);
    if (!Number.isFinite(qty) || qty <= 0) throw ApiError.badRequest(`Enter the quantity for ${batch.item_name} (${batch.batch_code})`);
    const childSum = Number(await db.WarehouseBatch.sum('quantity', { where: { tenant_id: tenantId, parent_batch_id: batchId }, transaction })) || 0;
    const taken = (used.get(batchId) || 0) + qty;
    const free = round2(Number(batch.quantity) - childSum - (reserved.get(batchId) || 0));
    if (taken > free + 0.0001) throw ApiError.badRequest(`Only ${free} ${batch.unit_of_measure || ''} of ${batch.batch_code} is available`);
    used.set(batchId, taken);
    const grnItem = batch.grn_item_id ? await db.GrnItem.findByPk(batch.grn_item_id, { attributes: ['id', 'material_type_id'], transaction }) : null;
    if (!asset && type === 'sale' && await isElectronic(grnItem?.material_type_id, transaction)) throw ApiError.badRequest(ELECTRONIC_MSG(batch.batch_code));
    const value = line.unitValue ?? line.unit_value;
    rows.push({
      outbound_id: outbound.id, warehouse_batch_id: batchId, asset_id: asset ? asset.id : null, grn_item_id: batch.grn_item_id || null,
      item_name: asset ? `${asset.item_name} · ${asset.asset_code}${asset.serial_number ? ` · SN ${asset.serial_number}` : ''}` : batch.item_name,
      material_type_id: grnItem?.material_type_id || null, unit_of_measure: batch.unit_of_measure || 'kg', quantity: qty,
      unit_value: value === '' || value == null ? null : Number(value),
    });
  }
  await db.OutboundItem.destroy({ where: { outbound_id: outbound.id }, transaction });
  for (const r of rows) await db.OutboundItem.create(r, { transaction });
}

const list = async (tenantId, filters = {}) => {
  const { offset, limit, search, status, type, dealId, from, to } = filters;
  const where = { tenant_id: tenantId };
  if (status && STATUSES.includes(status)) where.status = status;
  if (type && TYPES.includes(type)) where.outbound_type = type;
  if (dealId) where.deal_id = dealId;
  if (from || to) {
    where.created_at = {};
    if (from) where.created_at[Op.gte] = `${from} 00:00:00`;
    if (to) where.created_at[Op.lte] = `${to} 23:59:59`;
  }
  if (search) {
    const s = `%${String(search).trim()}%`;
    where[Op.or] = [
      { outbound_number: { [Op.like]: s } },
      { gatepass_number: { [Op.like]: s } },
      { vehicle_no: { [Op.like]: s } },
      { '$grn.grn_number$': { [Op.like]: s } },
      { '$deal.deal_number$': { [Op.like]: s } },
      { '$deal.title$': { [Op.like]: s } },
    ];
  }
  const { count, rows } = await db.Outbound.findAndCountAll({ where, include: includes, subQuery: false, offset, limit, order: [['id', 'DESC']], distinct: true });
  return { rows: rows.map((r) => r.get({ plain: true })), total: count };
};

const parseTags = (raw) => {
  if (raw == null) return null;
  try { const list = JSON.parse(raw); return Array.isArray(list) ? list : null; } catch (_) { return null; }
};

const getById = async (tenantId, id) => {
  const row = await db.Outbound.findOne({ where: { id, tenant_id: tenantId }, include: includes });
  if (!row) throw ApiError.notFound('Outbound entry not found');
  const plain = row.get({ plain: true });
  for (const item of plain.items || []) {
    item.batch_tags = (item.batch?.tags || []).map((t) => t.name);
    item.pdf_tags = parseTags(item.pdf_tags);
  }
  plain.events = (await db.OutboundEvent.findAll({
    where: { outbound_id: id }, order: [['id', 'DESC']],
    include: [{ model: db.User, as: 'user', attributes: ['id', 'first_name', 'last_name'], required: false }],
  })).map((e) => e.get({ plain: true }));
  plain.total_value = round2((plain.items || []).reduce((s, i) => s + (Number(i.quantity) || 0) * (Number(i.unit_value) || 0), 0));
  return plain;
};

function assertComplete({ type, companyId, supplierId, vehicleNo, personInCharge, items }) {
  if (type === 'sale' && !companyId) throw ApiError.badRequest('Select the client for this sale');
  if ((type === 'disposed' || type === 'free_service') && !supplierId) throw ApiError.badRequest('Select the vendor for this gatepass');
  if (!String(vehicleNo || '').trim()) throw ApiError.badRequest('Enter the vehicle number');
  if (!String(personInCharge || '').trim()) throw ApiError.badRequest('Enter the person in charge');
  if (!items.length) throw ApiError.badRequest('Add at least one item');
  for (const it of items) {
    if (!it.item_name) throw ApiError.badRequest('Every line needs an item');
    if (!it.unit_of_measure) throw ApiError.badRequest(`Select the unit of measure for ${it.item_name}`);
    if (!Number.isFinite(it.quantity) || it.quantity <= 0) throw ApiError.badRequest(`Enter the quantity for ${it.item_name}`);
    // Free-of-cost stock is received without a value; it needs a Value of Material (VoM) before it can be resold.
    if (type === 'sale' && it.asset_id && !(Number(it.unit_value) > 0)) throw ApiError.badRequest(`Enter the sale price for ${it.item_name}`);
    if (it.isFoc && type === 'sale' && !(Number(it.unit_value) > 0)) throw ApiError.badRequest(`Enter the Value of Material (VoM) per unit for ${it.item_name} before selling free-of-cost stock`);
  }
}

/** Material-type stock totals (only exist for approved GRNs, which is where batches come from). */
async function releaseInventory(tenantId, items, transaction) {
  let released = false;
  for (const it of items) {
    if (!it.material_type_id || !(it.quantity > 0)) continue;
    const inv = await db.Inventory.findOne({ where: { tenant_id: tenantId, warehouse_id: 1, material_type_id: it.material_type_id }, transaction });
    if (!inv) continue;
    const next = Math.max(0, round2(parseFloat(inv.total_quantity || 0) - it.quantity));
    await inv.update({ total_quantity: next, last_updated: new Date() }, { transaction });
    released = true;
  }
  return released;
}

/** Validates the draft, numbers the gatepass and marks every batch quantity sold / disposed. */
async function issueGatepass(tenantId, row, patch, userId, t) {
  const type = patch.outbound_type;
  const stored = (await db.OutboundItem.findAll({ where: { outbound_id: row.id }, order: [['id', 'ASC']], transaction: t })).map((i) => i.get({ plain: true }));
  const items = [];
  for (const i of stored) {
    const batch = i.warehouse_batch_id ? await db.WarehouseBatch.findByPk(i.warehouse_batch_id, { attributes: ['id', 'deal_id'], transaction: t }) : null;
    const deal = batch?.deal_id ? await db.Deal.findOne({ where: { id: batch.deal_id, tenant_id: tenantId }, attributes: ['deal_type'], transaction: t }) : null;
    items.push({ ...i, quantity: Number(i.quantity), isFoc: deal?.deal_type === 'free_of_charge' });
    if (type === 'sale' && !i.asset_id && batch && await isElectronic(i.material_type_id, t)) throw ApiError.badRequest(ELECTRONIC_MSG(i.item_name));
    if (type !== 'sale' && i.asset_id) throw ApiError.badRequest('Assets can only be sold on a sale outbound');
  }
  const merged = { ...row.get({ plain: true }), ...patch };
  assertComplete({ type, companyId: merged.company_id, supplierId: merged.supplier_id, vehicleNo: merged.vehicle_no, personInCharge: merged.person_in_charge, items });

  patch.gatepass_number = await nextGatepassNumber(tenantId, t);
  patch.gatepass_date = new Date().toISOString().slice(0, 10);
  patch.status = 'completed';
  patch.completed_at = new Date();

  const notes = `Gatepass ${patch.gatepass_number} (${row.outbound_number})`;
  for (const it of items) {
    if (!it.warehouse_batch_id) throw ApiError.badRequest('Every line must come from a warehouse batch');
    const batch = await db.WarehouseBatch.findOne({ where: { id: it.warehouse_batch_id, tenant_id: tenantId }, include: [warehouse.tagInclude], transaction: t });
    if (!batch) throw ApiError.badRequest('Batch not found');
    const blocker = warehouse.leaveBlocker(warehouse.decorate(batch));
    if (blocker) throw ApiError.badRequest(`${batch.batch_code}: ${blocker}`);
    const takenId = await warehouse.takeOut(tenantId, it.warehouse_batch_id, it.quantity, {
      status: type === 'sale' ? 'sold' : 'disposed', action: type === 'sale' ? 'sell' : 'dispose', notes, userId, transaction: t,
    });
    // Point the line at the batch (or group) that actually left, so it can be traced.
    if (takenId !== it.warehouse_batch_id) await db.OutboundItem.update({ warehouse_batch_id: takenId }, { where: { id: it.id }, transaction: t });
  }
  const assetLines = items.filter((x) => x.asset_id).map((x) => ({ assetId: x.asset_id, price: x.unit_value }));
  if (assetLines.length) await assetService.markSoldOnOutbound(tenantId, assetLines, { companyId: merged.company_id, outboundId: row.id, currency: merged.currency, userId, transaction: t });
  patch.inventory_released = await releaseInventory(tenantId, items, t);
  return `${patch.gatepass_number} (${type.replace('_', ' ')})`;
}

/** A fleet vehicle picked on the form: its plate fills the vehicle number so gatepasses and searches keep working. */
async function fleetVehicle(tenantId, vehicleId, t) {
  if (!vehicleId) return null;
  const v = await db.Vehicle.findOne({ where: { id: Number(vehicleId) || 0, tenant_id: tenantId }, transaction: t });
  if (!v) throw ApiError.badRequest('Vehicle not found');
  if (v.status === 'retired') throw ApiError.badRequest(`${v.code} is retired and cannot be used`);
  return { id: v.id, no: [v.plate_source, v.plate_code, v.plate_number].filter(Boolean).join(' ').slice(0, 50) };
}

/** New outbound entry from warehouse batches. With a type it is issued straight away (gatepass). */
const create = async (tenantId, body, actor = {}) => {
  const lines = Array.isArray(body.lines) ? body.lines : [];
  if (!lines.length) throw ApiError.badRequest('Pick at least one batch from the warehouse');
  const type = body.outboundType || null;
  if (type && !TYPES.includes(type)) throw ApiError.badRequest('Outbound type must be disposed, sale or free service');
  const id = await db.sequelize.transaction(async (t) => {
    const firstAsset = lines[0].assetId ? await db.Asset.findOne({ where: { id: Number(lines[0].assetId) || 0, tenant_id: tenantId }, attributes: ['warehouse_batch_id'], transaction: t }) : null;
    const first = await db.WarehouseBatch.findOne({ where: { id: firstAsset ? firstAsset.warehouse_batch_id : (Number(lines[0].batchId) || 0), tenant_id: tenantId }, transaction: t });
    if (!first) throw ApiError.badRequest('Batch not found');
    const deal = first.deal_id ? await db.Deal.findOne({ where: { id: first.deal_id, tenant_id: tenantId }, attributes: ['id', 'currency'], transaction: t }) : null;
    const grn = first.grn_id ? await db.Grn.findByPk(first.grn_id, { attributes: ['id', 'work_order_id'], transaction: t }) : null;
    const fv = await fleetVehicle(tenantId, body.vehicleId, t);
    const row = await db.Outbound.create({
      tenant_id: tenantId, outbound_number: await nextNumber(tenantId, t), grn_id: first.grn_id || null, deal_id: first.deal_id || null,
      work_order_id: grn?.work_order_id || null, currency: body.currency || deal?.currency || 'AED', status: 'pending_outbound',
      company_id: type && type !== 'sale' ? null : body.companyId || null,
      supplier_id: type === 'sale' ? null : body.supplierId || null,
      vehicle_id: fv ? fv.id : null, vehicle_no: fv ? fv.no : (String(body.vehicleNo || '').trim() || null), person_in_charge: String(body.personInCharge || '').trim() || null,
      description: String(body.description || '').trim() || null, created_by: actor.userId || null,
    }, { transaction: t });
    await setLines(tenantId, row, lines, t, type);
    await addEvent(row.id, actor.userId, 'created', 'Created from warehouse batches', t);
    if (type) {
      const patch = { outbound_type: type };
      const detail = await issueGatepass(tenantId, row, patch, actor.userId, t);
      await row.update(patch, { transaction: t });
      await addEvent(row.id, actor.userId, 'gatepass_issued', detail, t);
    }
    return row.id;
  });
  if (type) {
    const done = await db.Outbound.findOne({ where: { id, tenant_id: tenantId } });
    if (done?.vehicle_id) await require('./fleet/trip.service').outboundDispatched(tenantId, done.get({ plain: true }), actor.userId);
  }
  return getById(tenantId, id);
};

const update = async (tenantId, id, body, actor = {}) => {
  const t = await db.sequelize.transaction();
  try {
    const row = await db.Outbound.findOne({ where: { id, tenant_id: tenantId }, transaction: t, lock: t.LOCK.UPDATE });
    if (!row) throw ApiError.notFound('Outbound entry not found');
    const completed = row.status === 'completed';
    const patch = { updated_by: actor.userId || null };
    const log = [];

    for (const [k, col] of [['vehicleNo', 'vehicle_no'], ['personInCharge', 'person_in_charge'], ['description', 'description'], ['notes', 'notes']]) {
      if (body[k] !== undefined) patch[col] = String(body[k] ?? '').trim() || null;
    }
    if (body.vehicleId !== undefined) {
      const fv = await fleetVehicle(tenantId, body.vehicleId, t);
      patch.vehicle_id = fv ? fv.id : null;
      if (fv) patch.vehicle_no = fv.no;
    }

    if (completed) {
      if (body.outboundType !== undefined && body.outboundType !== row.outbound_type) {
        throw ApiError.badRequest('The gatepass is already issued, so the type cannot be changed');
      }
      await row.update(patch, { transaction: t });
      await addEvent(row.id, actor.userId, 'updated', 'Vehicle / person in charge / description updated', t);
    } else {
      const type = body.outboundType !== undefined ? (body.outboundType || null) : row.outbound_type;
      if (type && !TYPES.includes(type)) throw ApiError.badRequest('Outbound type must be disposed, sale or free service');
      patch.outbound_type = type;
      if (body.companyId !== undefined) patch.company_id = body.companyId || null;
      if (body.supplierId !== undefined) patch.supplier_id = body.supplierId || null;
      if (type === 'sale') patch.supplier_id = null;
      if (type === 'disposed' || type === 'free_service') patch.company_id = null;

      if (body.lines !== undefined) await setLines(tenantId, row, body.lines, t, type);

      if (type) log.push(['gatepass_issued', await issueGatepass(tenantId, row, patch, actor.userId, t)]);
      else log.push(['updated', 'Details saved']);
      await row.update(patch, { transaction: t });
      for (const [a, d] of log) await addEvent(row.id, actor.userId, a, d, t);
    }
    await t.commit();
    if (!completed && patch.status === 'completed') {
      const done = await db.Outbound.findOne({ where: { id, tenant_id: tenantId } });
      if (done?.vehicle_id) await require('./fleet/trip.service').outboundDispatched(tenantId, done.get({ plain: true }), actor.userId);
    }
    return getById(tenantId, id);
  } catch (e) {
    await t.rollback();
    throw e;
  }
};

/** Chooses what is printed on the gatepass. Material tracking tags are never touched. */
const setGatepassTags = async (tenantId, id, items, actor = {}) => {
  const row = await db.Outbound.findOne({ where: { id, tenant_id: tenantId } });
  if (!row) throw ApiError.notFound('Outbound entry not found');
  if (!Array.isArray(items) || !items.length) throw ApiError.badRequest('Nothing to save');
  await db.sequelize.transaction(async (t) => {
    for (const entry of items) {
      let tags = null;
      if (entry.tags !== null && entry.tags !== undefined) {
        if (!Array.isArray(entry.tags)) throw ApiError.badRequest('Tags must be a list');
        const seen = new Map();
        entry.tags.map((x) => String(x || '').trim().slice(0, 40)).filter(Boolean).forEach((x) => { if (!seen.has(x.toLowerCase())) seen.set(x.toLowerCase(), x); });
        if (seen.size > 15) throw ApiError.badRequest('At most 15 tags can be printed on one line');
        tags = JSON.stringify([...seen.values()]);
      }
      await db.OutboundItem.update({ pdf_tags: tags }, { where: { id: Number(entry.id) || 0, outbound_id: row.id }, transaction: t });
    }
    await addEvent(row.id, actor.userId, 'gatepass_tags', 'Tags printed on the gatepass changed', t);
  });
  return getById(tenantId, id);
};

// ── Delivery date: sales request, operations confirm or ask for another date ──────────────────────
const requestDelivery = async (tenantId, id, { date, notes }, actor = {}) => {
  if (!date) throw ApiError.badRequest('Choose the delivery date');
  const row = await db.Outbound.findOne({ where: { id, tenant_id: tenantId } });
  if (!row) throw ApiError.notFound('Outbound entry not found');
  await row.update({
    requested_delivery_date: date, delivery_date_status: 'pending', confirmed_delivery_date: null,
    delivery_reschedule_note: null, delivery_notes: notes ? String(notes).trim() : null, delivery_requested_by: actor.userId || null,
  });
  await addEvent(row.id, actor.userId, 'delivery_requested', `Delivery requested for ${date}${notes ? ` — ${notes}` : ''}`);
  return getById(tenantId, id);
};

/** Operations choose the delivery date themselves; there is nothing to request or confirm. */
const setDeliveryDate = async (tenantId, id, { date, notes }, actor = {}) => {
  if (!date || Number.isNaN(new Date(date).getTime())) throw ApiError.badRequest('Choose the delivery date');
  const row = await db.Outbound.findOne({ where: { id, tenant_id: tenantId } });
  if (!row) throw ApiError.notFound('Outbound entry not found');
  await row.update({
    requested_delivery_date: date, confirmed_delivery_date: date, delivery_date_status: 'confirmed', delivery_reschedule_note: null,
    delivery_notes: notes ? String(notes).trim() : null, delivery_requested_by: actor.userId || null,
  });
  await addEvent(row.id, actor.userId, 'delivery_confirmed', `Delivery date set to ${date}${notes ? ` — ${notes}` : ''}`);
  return getById(tenantId, id);
};

const confirmDelivery = async (tenantId, id, actor = {}) => {
  const row = await db.Outbound.findOne({ where: { id, tenant_id: tenantId } });
  if (!row) throw ApiError.notFound('Outbound entry not found');
  if (!row.requested_delivery_date) throw ApiError.badRequest('No delivery date has been requested');
  await row.update({ delivery_date_status: 'confirmed', confirmed_delivery_date: row.requested_delivery_date, delivery_reschedule_note: null });
  await addEvent(row.id, actor.userId, 'delivery_confirmed', `Delivery confirmed for ${row.requested_delivery_date}`);
  return getById(tenantId, id);
};

const requestReschedule = async (tenantId, id, note, actor = {}) => {
  const row = await db.Outbound.findOne({ where: { id, tenant_id: tenantId } });
  if (!row) throw ApiError.notFound('Outbound entry not found');
  if (!row.requested_delivery_date) throw ApiError.badRequest('No delivery date has been requested');
  await row.update({ delivery_date_status: 'reschedule_requested', delivery_reschedule_note: note ? String(note).trim() : null });
  await addEvent(row.id, actor.userId, 'delivery_reschedule_requested', note || 'Operations asked for another date');
  return getById(tenantId, id);
};

const pendingCount = (tenantId) => db.Outbound.count({ where: { tenant_id: tenantId, status: 'pending_outbound' } }).catch(() => 0);

module.exports = {
  setGatepassTags, TYPES, STATUSES, availableBatches, create, list, getById, update,
  requestDelivery, setDeliveryDate, confirmDelivery, requestReschedule, pendingCount,
};
