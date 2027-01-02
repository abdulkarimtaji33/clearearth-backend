/**
 * Warehouse material tracking: every GRN line becomes a batch that is tagged, located, segregated (split into child
 * batches), processed and traced to its final outcome, with the full movement history kept.
 */
const db = require('../models');
const ApiError = require('../utils/apiError');

const { Op } = db.Sequelize;

const DEFAULT_TAGS = [
  ['material_type', ['E-Waste', 'Laptop', 'Mobile Phone', 'PCB', 'Metal', 'Plastic', 'Battery']],
  ['condition', ['Pending Inspection', 'Reusable', 'Needs Repair', 'Damaged', 'For Recycling']],
  ['action', ['Inspect', 'Refurbish', 'Dismantle', 'Recycle', 'Ready for Sale', 'For Destruction']],
  ['special', ['Data Destruction Required', 'Hazardous Handling', 'Customer Hold']],
];
const BLOCKING_TAGS = ['Customer Hold'];
const TAG_GROUPS = ['material_type', 'condition', 'action', 'special'];

/** Formal workflow stage (a status), as opposed to a tag which only describes the material. */
const STATUSES = {
  inspection_pending: 'Inspection pending',
  inspected: 'Inspected',
  in_refurbishment: 'In refurbishment',
  in_dismantling: 'In dismantling',
  in_recycling: 'In recycling',
  ready_for_sale: 'Ready for sale',
  for_destruction: 'For destruction',
  destroyed: 'Destroyed',
  sold: 'Sold',
  transferred: 'Transferred',
  disposed: 'Disposed',
};

/** Segregation categories chosen when splitting a batch (or on inspection). */
const CATEGORIES = {
  reusable: { label: 'Good / reusable', status: 'inspected', tag: 'Reusable' },
  refurbishable: { label: 'Refurbishable', status: 'in_refurbishment', tag: 'Refurbish' },
  dismantling: { label: 'For dismantling', status: 'in_dismantling', tag: 'Dismantle' },
  recyclable: { label: 'Recyclable', status: 'in_recycling', tag: 'Recycle' },
  destruction: { label: 'For destruction', status: 'for_destruction', tag: 'For Destruction' },
};

/** Actions the employee can confirm after scanning a label. 'to' is the resulting status (null = unchanged). */
const ACTIONS = {
  inspect: { label: 'Record inspection', to: 'inspected', from: ['inspection_pending'] },
  refurbish: { label: 'Send to refurbishment', to: 'in_refurbishment', from: ['inspected', 'inspection_pending'] },
  dismantle: { label: 'Send to dismantling', to: 'in_dismantling', from: ['inspected', 'inspection_pending'] },
  recycle: { label: 'Send to recycling', to: 'in_recycling', from: ['inspected', 'inspection_pending'] },
  destroy: { label: 'Send for destruction', to: 'for_destruction', from: ['inspected', 'inspection_pending'] },
  destruction_done: { label: 'Mark as destroyed', to: 'destroyed', from: ['for_destruction'] },
  ready_for_sale: { label: 'Mark ready for sale', to: 'ready_for_sale', from: ['inspected', 'in_refurbishment', 'in_dismantling'] },
  sell: { label: 'Record sale', to: 'sold', from: ['ready_for_sale', 'inspected'] },
  transfer: { label: 'Transfer out', to: 'transferred', from: ['inspected', 'ready_for_sale', 'in_refurbishment', 'in_dismantling', 'in_recycling'] },
  dispose: { label: 'Record disposal', to: 'disposed', from: ['in_recycling', 'in_dismantling', 'destroyed', 'inspected'] },
  move: { label: 'Move to another location', to: null, from: null },
};
const FINAL = ['sold', 'transferred', 'disposed', 'destroyed'];
// With "Data Destruction Required" the material cannot leave or be sold until it has been destroyed.
const NEEDS_DESTRUCTION_FIRST = ['ready_for_sale', 'sell', 'transfer', 'dispose', 'refurbish'];

const tagInclude = { model: db.WarehouseTag, as: 'tags', attributes: ['id', 'name', 'tag_group', 'blocks_processing'], through: { attributes: [] }, required: false };

const ensureDefaultTags = async (tenantId) => {
  const count = await db.WarehouseTag.count({ where: { tenant_id: tenantId } });
  if (count > 0) return;
  const rows = [];
  DEFAULT_TAGS.forEach(([group, names]) => names.forEach((name) => rows.push({ tenant_id: tenantId, name, tag_group: group, blocks_processing: BLOCKING_TAGS.includes(name) })));
  await db.WarehouseTag.bulkCreate(rows, { ignoreDuplicates: true });
};

const listTags = async (tenantId) => {
  await ensureDefaultTags(tenantId);
  return db.WarehouseTag.findAll({ where: { tenant_id: tenantId, is_active: true }, order: [['tag_group', 'ASC'], ['name', 'ASC']] });
};

const createTag = async (tenantId, { name, tagGroup, blocksProcessing }) => {
  const n = String(name || '').trim();
  if (!n) throw ApiError.badRequest('Tag name is required');
  if (!TAG_GROUPS.includes(tagGroup)) throw ApiError.badRequest('Choose a tag group');
  const dup = await db.WarehouseTag.findOne({ where: { tenant_id: tenantId, name: n } });
  if (dup) throw ApiError.badRequest('A tag with this name already exists');
  return db.WarehouseTag.create({ tenant_id: tenantId, name: n.slice(0, 80), tag_group: tagGroup, blocks_processing: Boolean(blocksProcessing) && tagGroup === 'special' });
};

const tagByName = async (tenantId, name, transaction) => db.WarehouseTag.findOne({ where: { tenant_id: tenantId, name }, transaction });

const logMovement = (tenantId, batchId, data, userId, transaction) => db.WarehouseMovement.create({
  tenant_id: tenantId, batch_id: batchId, user_id: userId || null, ...data,
}, { transaction });

/** Short readable part of a batch code from the item name (the product, before any " - detail"): "Laptop - Dell" -> "laptop". */
const itemSlug = (name) => String(name || 'item').split(/\s+[-–]\s+/)[0].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24).replace(/-+$/, '') || 'item';

/** Receipt / batch references come from the GRN number and the item: GRN-7 -> INW-7 / BATCH-7-laptop. Same item twice gets -2. */
const codesFor = (grn, item, used = new Set()) => {
  const tail = String(grn.grn_number || `${grn.id}`).replace(/^GRN-?/i, '');
  const base = `BATCH-${tail}-${itemSlug(item.item_name)}`;
  let batch = base;
  for (let n = 2; used.has(batch); n += 1) batch = `${base}-${n}`;
  used.add(batch);
  return { receipt: `INW-${tail}`, batch };
};

/** One batch per GRN line, created when the GRN is approved (idempotent: lines that already have a batch are skipped). */
const createForGrn = async (tenantId, grnId, userId = null) => {
  await ensureDefaultTags(tenantId);
  const grn = await db.Grn.findOne({
    where: { id: grnId, tenant_id: tenantId },
    include: [
      { model: db.GrnItem, as: 'items', include: [{ model: db.MaterialType, as: 'materialType', required: false }] },
      { model: db.Deal, as: 'deal', required: false, include: [{ model: db.Company, as: 'company', attributes: ['company_name'], required: false }] },
      { model: db.StorageFacility, as: 'storageFacility', attributes: ['name'], required: false },
    ],
    order: [[{ model: db.GrnItem, as: 'items' }, 'id', 'ASC']],
  });
  if (!grn || !grn.items?.length) return 0;
  const pending = await tagByName(tenantId, 'Pending Inspection');
  const ewaste = await tagByName(tenantId, 'E-Waste');
  let created = 0;
  const forIt = [];
  const usedCodes = new Set((await db.WarehouseBatch.findAll({ where: { tenant_id: tenantId, grn_id: grn.id, parent_batch_id: null }, attributes: ['batch_code'] })).map((b) => b.batch_code));
  for (let i = 0; i < grn.items.length; i++) {
    const item = grn.items[i];
    const exists = await db.WarehouseBatch.findOne({ where: { tenant_id: tenantId, grn_item_id: item.id, parent_batch_id: null } });
    if (exists) continue;
    const codes = codesFor(grn, item, usedCodes);
    const batch = await db.WarehouseBatch.create({
      tenant_id: tenantId,
      batch_code: codes.batch,
      receipt_code: codes.receipt,
      grn_id: grn.id,
      grn_item_id: item.id,
      deal_id: grn.deal_id || null,
      customer_name: grn.deal?.company?.company_name || null,
      item_name: item.item_name,
      quantity: item.quantity,
      unit_of_measure: item.unit_of_measure,
      status: 'inspection_pending',
      for_it_technician: Boolean(item.for_it_technician),
      location: grn.storageFacility?.name || null,
      received_at: grn.approved_at || new Date(),
      created_by: userId,
    });
    const tags = [pending, ewaste].filter(Boolean);
    const typeName = item.materialType?.display_name;
    if (typeName) {
      const match = await tagByName(tenantId, typeName);
      if (match) tags.push(match);
    }
    if (tags.length) await db.WarehouseBatchTag.bulkCreate(tags.map((t) => ({ batch_id: batch.id, tag_id: t.id })), { ignoreDuplicates: true });
    await logMovement(tenantId, batch.id, { action: 'received', quantity: item.quantity, to_status: 'inspection_pending', to_location: batch.location, notes: `Received on ${grn.grn_number}` }, userId);
    if (item.for_it_technician) forIt.push(`${item.item_name} (${Number(item.quantity).toLocaleString()} ${item.unit_of_measure || ''})`.trim());
    created++;
  }
  // The IT Technicians hear about the material marked for them.
  if (forIt.length) {
    try {
      const techs = await listTechnicians(tenantId);
      await require('./notification.service').createForUsers(tenantId, techs.map((t) => t.id), {
        type: 'warehouse_for_it',
        title: 'E-waste marked for the IT Technician',
        message: `${grn.grn_number}: ${forIt.join(', ')}`,
        entityType: 'grn',
        entityId: grn.id,
      });
    } catch (e) { /* a missed notification must not stop the receipt */ }
  }
  return created;
};

/** Backfill batches for GRNs that were approved before warehouse tracking existed (idempotent). */
const backfillFromGrns = async () => {
  const grns = await db.Grn.findAll({ where: { status: 'approved' }, attributes: ['id', 'tenant_id'], order: [['id', 'ASC']] });
  let n = 0;
  for (const g of grns) n += await createForGrn(g.tenant_id, g.id, null);
  return n;
};

const plain = (b) => (b && b.get ? b.get({ plain: true }) : b);

const decorate = (row) => {
  const b = plain(row);
  const tags = b.tags || [];
  b.blocked = tags.some((t) => t.blocks_processing);
  b.data_destruction_required = tags.some((t) => t.name === 'Data Destruction Required');
  b.status_label = STATUSES[b.status] || b.status;
  return b;
};

/**
 * Roles can be limited to some material types (Roles > Data scope). These helpers turn the allowed type ids into SQL
 * restrictions on batches (via the GRN item a batch came from). null = no limit. A batch with no GRN item has no
 * material type, so a limited role does not see it.
 */
const safeIds = (typeIds) => (typeIds || []).map(Number).filter((n) => Number.isInteger(n) && n >= 0).join(',') || '0';
const itemsOfTypes = (typeIds) => `SELECT id FROM grn_items WHERE material_type_id IN (${safeIds(typeIds)})`;
const batchTypeLimit = (typeIds, col = '`WarehouseBatch`.`grn_item_id`') => (typeIds ? db.sequelize.literal(`${col} IN (${itemsOfTypes(typeIds)})`) : null);
const typeLimitWhere = (typeIds, col) => (typeIds ? { [Op.and]: [batchTypeLimit(typeIds, col)] } : {});

/** 404 when the batch is outside the material types this user may see. */
const assertBatchAccess = async (tenantId, id, typeIds) => {
  if (!typeIds) return;
  const row = await db.WarehouseBatch.findOne({ where: { id, tenant_id: tenantId }, attributes: ['id', 'grn_item_id'] });
  const allowed = row && row.grn_item_id ? await db.GrnItem.count({ where: { id: row.grn_item_id, material_type_id: typeIds } }) : 0;
  if (!allowed) throw ApiError.notFound('Batch not found');
};

const batchWhere = (tenantId, f = {}) => {
  const where = { tenant_id: tenantId };
  if (f.typeIds) where[Op.and] = [batchTypeLimit(f.typeIds)];
  if (f.status) where.status = f.status;
  if (f.location) where.location = { [Op.like]: `%${f.location}%` };
  if (f.customer) where.customer_name = { [Op.like]: `%${f.customer}%` };
  if (f.grnId) where.grn_id = Number(f.grnId);
  if (f.batch) where.batch_code = { [Op.like]: `%${f.batch}%` };
  if (f.handover === 'for_it') { where.for_it_technician = true; where.handover_to = null; }
  else if (f.handover === 'me' && f.userId) where.handover_to = f.userId;
  else if (f.handover === 'any') where.handover_to = { [Op.ne]: null };
  else if (f.handover === 'none') where.handover_to = null;
  if (f.search) {
    const s = `%${String(f.search).trim()}%`;
    where[Op.or] = [
      { batch_code: { [Op.like]: s } }, { receipt_code: { [Op.like]: s } }, { item_name: { [Op.like]: s } }, { customer_name: { [Op.like]: s } },
      { grn_id: { [Op.in]: db.sequelize.literal(`(SELECT id FROM grns WHERE tenant_id = ${Number(tenantId)} AND grn_number LIKE ${db.sequelize.escape(s)})`) } },
      { grn_item_id: { [Op.in]: db.sequelize.literal(`(SELECT id FROM grn_items WHERE make LIKE ${db.sequelize.escape(s)} OR model LIKE ${db.sequelize.escape(s)} OR serial_number LIKE ${db.sequelize.escape(s)})`) } },
      { deal_id: { [Op.in]: db.sequelize.literal(`(SELECT id FROM deals WHERE tenant_id = ${Number(tenantId)} AND (deal_number LIKE ${db.sequelize.escape(s)} OR title LIKE ${db.sequelize.escape(s)}))`) } },
    ];
  }
  if (f.dateFrom || f.dateTo) {
    where.received_at = {};
    if (f.dateFrom) where.received_at[Op.gte] = new Date(`${String(f.dateFrom).slice(0, 10)}T00:00:00`);
    if (f.dateTo) where.received_at[Op.lte] = new Date(`${String(f.dateTo).slice(0, 10)}T23:59:59`);
  }
  return where;
};

const list = async (tenantId, filters = {}) => {
  const { offset, limit, tagId, condition, blocked } = filters;
  const where = batchWhere(tenantId, filters);
  if (filters.materialTypeId) {
    const items = await db.GrnItem.findAll({ where: { material_type_id: Number(filters.materialTypeId) }, attributes: ['id'], raw: true });
    where.grn_item_id = { [Op.in]: items.length ? items.map((i) => i.id) : [0] };
  }
  const tagIds = [tagId, condition].filter(Boolean);
  let idFilter = null;
  if (tagIds.length) {
    for (const t of tagIds) {
      const rows = await db.WarehouseBatchTag.findAll({ where: { tag_id: t }, attributes: ['batch_id'], raw: true });
      const ids = rows.map((r) => r.batch_id);
      idFilter = idFilter ? idFilter.filter((x) => ids.includes(x)) : ids;
    }
  }
  if (blocked === '1' || blocked === 'true') {
    const rows = await db.sequelize.query(
      'SELECT DISTINCT bt.batch_id FROM warehouse_batch_tags bt JOIN warehouse_tags t ON t.id = bt.tag_id WHERE t.blocks_processing = 1 AND t.tenant_id = ?',
      { replacements: [tenantId], type: db.sequelize.QueryTypes.SELECT }
    );
    const ids = rows.map((r) => r.batch_id);
    idFilter = idFilter ? idFilter.filter((x) => ids.includes(x)) : ids;
  }
  if (idFilter) where.id = idFilter.length ? { [Op.in]: idFilter } : { [Op.in]: [0] };
  // Three levels: the receipt (one per GRN) > its item batches > the groups an item batch was split into.
  const matched = await db.WarehouseBatch.findAll({ where, attributes: ['id', 'parent_batch_id'], raw: true });
  const rootIds = [...new Set(matched.map((m) => m.parent_batch_id || m.id))];
  if (!rootIds.length) return { batches: [], total: 0, summary: { totals: [] } };
  const roots = await db.WarehouseBatch.findAll({ where: { tenant_id: tenantId, id: { [Op.in]: rootIds } }, attributes: ['id', 'grn_id'], raw: true });
  // One entry per item batch (newest GRN first, a GRN's items in order).
  const keyOf = (r) => `b${r.id}`;
  const orderedKeys = [...roots].sort((a, b) => (b.grn_id || 0) - (a.grn_id || 0) || a.id - b.id).map(keyOf);
  const start = Number(offset) || 0;
  const pageKeys = Number(limit) ? orderedKeys.slice(start, start + Number(limit)) : orderedKeys;
  const pageKeySet = new Set(pageKeys);
  const pageRootIds = roots.filter((r) => pageKeySet.has(keyOf(r))).map((r) => r.id);
  if (!pageRootIds.length) return { batches: [], total: orderedKeys.length };
  const rows = await db.WarehouseBatch.findAll({
    where: { tenant_id: tenantId, id: { [Op.in]: pageRootIds } },
    include: [tagInclude, { model: db.WarehouseBatch, as: 'children', required: false, include: [tagInclude] }, { model: db.Grn, as: 'grn', required: false, attributes: ['id', 'grn_number'] }, { model: db.Deal, as: 'deal', required: false, attributes: ['id', 'deal_number', 'title'] }],
    order: [['id', 'ASC'], [{ model: db.WarehouseBatch, as: 'children' }, 'id', 'ASC']],
  });
  const matchedIds = new Set(matched.map((m) => m.id));
  const lines = rows.map((r) => {
    const b = decorate(r);
    b.children = (b.children || []).map(decorate);
    b.allocated_quantity = b.children.reduce((sum, c) => sum + (Number(c.quantity) || 0), 0);
    // The batch keeps its full numbers; only the groups that match the filters are listed under it.
    b.group_count = b.children.length;
    b.stock_children = b.children.map((c) => ({ quantity: c.quantity, status: c.status }));
    b.children = b.children.filter((c) => matchedIds.has(c.id));
    return b;
  });
  // Material type of every batch (and its groups), from the GRN item it came from.
  const itemIds = [...new Set(lines.flatMap((l) => [l.grn_item_id, ...(l.children || []).map((c) => c.grn_item_id)]).filter(Boolean))];
  const typeRows = itemIds.length ? await db.GrnItem.findAll({ where: { id: itemIds }, attributes: ['id', 'make', 'model', 'serial_number'], include: [{ model: db.MaterialType, as: 'materialType', attributes: ['display_name', 'value'], required: false }] }) : [];
  const typeOf = new Map(typeRows.map((t) => [t.id, t.materialType?.display_name || t.materialType?.value || null]));
  const itemOf = new Map(typeRows.map((t) => [t.id, t]));
  lines.forEach((l) => {
    l.material_type = typeOf.get(l.grn_item_id) || null;
    const it = itemOf.get(l.grn_item_id);
    l.make = it?.make || null; l.model = it?.model || null; l.serial_number = it?.serial_number || null;
    (l.children || []).forEach((c) => { c.material_type = typeOf.get(c.grn_item_id) || null; });
  });
  const byKey = new Map();
  lines.forEach((l) => { const k = keyOf(l); if (!byKey.has(k)) byKey.set(k, []); byKey.get(k).push(l); });
  const batches = pageKeys.map((k) => {
    const items = byKey.get(k) || [];
    const first = items[0];
    const statusCounts = {};
    items.forEach((i) => { statusCounts[i.status_label] = (statusCounts[i.status_label] || 0) + 1; });
    return {
      key: k,
      is_receipt: Boolean(first.grn_id),
      batch_code: first.grn_id && first.receipt_code ? String(first.receipt_code).replace(/^INW-/i, 'BATCH-') : first.batch_code,
      receipt_code: first.receipt_code,
      grn: first.grn || null,
      customer_name: first.customer_name,
      received_at: first.received_at,
      blocked: items.some((i) => i.blocked),
      status_counts: Object.entries(statusCounts).map(([label, count]) => ({ label, count })),
      lines: items,
    };
  });
  // Quantities across every matching batch (not only this page), one line per unit: received, in stock, sold, disposed, transferred.
  const all = await db.WarehouseBatch.findAll({
    where: { tenant_id: tenantId, id: { [Op.in]: rootIds } },
    attributes: ['id', 'quantity', 'status', 'unit_of_measure'],
    include: [{ model: db.WarehouseBatch, as: 'children', required: false, attributes: ['id', 'quantity', 'status'] }],
  });
  const byUnit = new Map();
  all.forEach((r) => {
    const qty = Number(r.quantity) || 0;
    const kids = r.children || [];
    const loose = Math.max(0, qty - kids.reduce((n, c) => n + (Number(c.quantity) || 0), 0));
    // Only the parts that match every filter count: matching groups, plus the batch's own unassigned part when the batch itself matches.
    const parts = kids.filter((c) => matchedIds.has(c.id)).map((c) => ({ q: Number(c.quantity) || 0, st: c.status }));
    if (matchedIds.has(r.id) && loose > 0) parts.push({ q: loose, st: r.status });
    const u = byUnit.get(r.unit_of_measure || '') || { unit: r.unit_of_measure || '', received: 0, sold: 0, disposed: 0, transferred: 0, inStock: 0 };
    parts.forEach(({ q, st }) => {
      u.received += q;
      if (st === 'sold') u.sold += q;
      else if (st === 'disposed') u.disposed += q;
      else if (st === 'transferred') u.transferred += q;
      else u.inStock += q;
    });
    byUnit.set(u.unit, u);
  });
  return { batches, total: orderedKeys.length, summary: { totals: [...byUnit.values()] } };
};

const getById = async (tenantId, id) => {
  const row = await db.WarehouseBatch.findOne({
    where: { id, tenant_id: tenantId },
    include: [
      tagInclude,
      { model: db.WarehouseBatch, as: 'children', required: false, include: [tagInclude] },
      { model: db.WarehouseBatch, as: 'parent', required: false, attributes: ['id', 'batch_code'] },
      { model: db.Grn, as: 'grn', required: false, attributes: ['id', 'grn_number'] },
      { model: db.User, as: 'handoverUser', required: false, attributes: ['id', 'first_name', 'last_name'] },
      { model: db.User, as: 'handoverByUser', required: false, attributes: ['id', 'first_name', 'last_name'] },
    ],
  });
  if (!row) throw ApiError.notFound('Batch not found');
  const batch = decorate(row);
  batch.children = (batch.children || []).map(decorate);
  const moves = await db.WarehouseMovement.findAll({
    where: { tenant_id: tenantId, batch_id: id },
    include: [{ model: db.User, as: 'user', attributes: ['id', 'first_name', 'last_name'], required: false }],
    order: [['id', 'DESC']],
  });
  batch.movements = moves.map((m) => m.get({ plain: true }));
  const allocated = batch.children.reduce((s, c) => s + (Number(c.quantity) || 0), 0);
  batch.allocated_quantity = allocated;
  batch.unallocated_quantity = Math.max(0, (Number(batch.quantity) || 0) - allocated);
  batch.available_actions = availableActions(batch);
  // Handed over itself, or split from a batch that was: operations can no longer act on it.
  batch.handed_over = Boolean(batch.handover_to);
  if (!batch.handed_over && row.parent_batch_id) {
    const parent = await db.WarehouseBatch.findOne({ where: { id: row.parent_batch_id, tenant_id: tenantId }, attributes: ['handover_to'] });
    batch.handed_over = Boolean(parent?.handover_to);
  }
  return batch;
};

const availableActions = (batch) => {
  if (FINAL.includes(batch.status) && batch.status !== 'destroyed') return ['move'];
  return Object.entries(ACTIONS)
    .filter(([key, a]) => {
      if (key === 'move') return true;
      if (a.from && !a.from.includes(batch.status)) return false;
      if (batch.data_destruction_required && NEEDS_DESTRUCTION_FIRST.includes(key)) return false;
      return true;
    })
    .map(([key]) => key);
};

const scan = async (tenantId, code) => {
  // Labels printed before the numbers were shortened (BATCH-2026-0007-1) still scan.
  const c = String(code || '').trim().replace(/^(BATCH|INW)-20\d{2}-0*(\d+)/i, '$1-$2');
  if (!c) throw ApiError.badRequest('Scan or type a batch code');
  let row = await db.WarehouseBatch.findOne({ where: { tenant_id: tenantId, [Op.or]: [{ batch_code: c }, { receipt_code: c }] }, attributes: ['id'] });
  if (!row) {
    // Labels printed with the line number (BATCH-5-1, BATCH-5-1-A) still scan: line 1 of GRN-5.
    const m = c.match(/^BATCH-(\d+)-(\d+)(-[A-Z]+\d*)?$/i);
    if (m) {
      const items = await db.WarehouseBatch.findAll({ where: { tenant_id: tenantId, receipt_code: `INW-${m[1]}`, parent_batch_id: null }, order: [['id', 'ASC']], attributes: ['id', 'batch_code'] });
      const hit = items[Number(m[2]) - 1];
      if (hit) row = await db.WarehouseBatch.findOne({ where: { tenant_id: tenantId, batch_code: `${hit.batch_code}${(m[3] || '').toUpperCase()}` }, attributes: ['id'] }) || hit;
    }
  }
  if (!row) throw ApiError.notFound('No material found for this code');
  return getById(tenantId, row.id);
};

const loadBatch = async (tenantId, id) => {
  const b = await db.WarehouseBatch.findOne({ where: { id, tenant_id: tenantId }, include: [tagInclude] });
  if (!b) throw ApiError.notFound('Batch not found');
  return b;
};

/** Once material is handed over to an IT Technician, only the technicians (and administrators) can act on it. */
const assertNotHandedOver = async (tenantId, batch, user) => {
  const role = user?.role?.name;
  if (['it_technician', 'super_admin', 'admin', 'tenant_admin'].includes(role)) return;
  let held = batch.handover_to ? batch : null;
  if (!held && batch.parent_batch_id) {
    const parent = await db.WarehouseBatch.findOne({ where: { id: batch.parent_batch_id, tenant_id: tenantId }, attributes: ['id', 'batch_code', 'handover_to'] });
    if (parent?.handover_to) held = parent;
  }
  if (held) throw ApiError.badRequest(`${held.batch_code} was handed over to the IT Technician, so operations can no longer take action on it`);
};

const addTag = async (tenantId, id, tagId, user) => {
  const batch = await loadBatch(tenantId, id);
  await assertNotHandedOver(tenantId, batch, user);
  const tag = await db.WarehouseTag.findOne({ where: { id: tagId, tenant_id: tenantId } });
  if (!tag) throw ApiError.notFound('Tag not found');
  await db.WarehouseBatchTag.findOrCreate({ where: { batch_id: batch.id, tag_id: tag.id } });
  await logMovement(tenantId, batch.id, { action: 'tag_added', notes: tag.name }, user?.id);
  return getById(tenantId, id);
};

const removeTag = async (tenantId, id, tagId, user, canRelease) => {
  const batch = await loadBatch(tenantId, id);
  await assertNotHandedOver(tenantId, batch, user);
  const tag = await db.WarehouseTag.findOne({ where: { id: tagId, tenant_id: tenantId } });
  if (!tag) throw ApiError.notFound('Tag not found');
  if (tag.blocks_processing && !canRelease) throw ApiError.forbidden(`Only a manager can remove the "${tag.name}" tag`);
  await db.WarehouseBatchTag.destroy({ where: { batch_id: batch.id, tag_id: tag.id } });
  await logMovement(tenantId, batch.id, { action: 'tag_removed', notes: tag.name }, user?.id);
  return getById(tenantId, id);
};

const swapConditionTag = async (tenantId, batchId, tagName, transaction) => {
  const pending = await tagByName(tenantId, 'Pending Inspection', transaction);
  if (pending && tagName !== 'Pending Inspection') await db.WarehouseBatchTag.destroy({ where: { batch_id: batchId, tag_id: pending.id }, transaction });
};

/** Confirm an action (inspect, move to refurbishment, record sale ...) on a batch. */
const performAction = async (tenantId, id, user, body, canAuthorize) => {
  const { action, quantity, location, notes, condition } = body || {};
  const def = ACTIONS[action];
  if (!def) throw ApiError.badRequest('Choose an action');
  const batch = await loadBatch(tenantId, id);
  await assertNotHandedOver(tenantId, batch, user);
  const b = decorate(batch);
  if (b.blocked && action !== 'move' && !canAuthorize) {
    throw ApiError.forbidden('This material is on hold (Customer Hold). A manager must authorize processing or remove the hold first.');
  }
  if (!availableActions(b).includes(action)) {
    throw ApiError.badRequest(
      b.data_destruction_required && NEEDS_DESTRUCTION_FIRST.includes(action)
        ? 'Data destruction is required first: send the material for destruction and mark it destroyed before this step.'
        : `"${def.label}" is not allowed while the material is "${STATUSES[b.status]}"`
    );
  }
  const newLocation = String(location || '').trim() || null;
  if (action === 'move' && !newLocation) throw ApiError.badRequest('Enter the new location');
  const qty = quantity === undefined || quantity === null || quantity === '' ? null : Number(quantity);
  if (qty !== null && (!(qty > 0) || qty > Number(batch.quantity))) throw ApiError.badRequest('Quantity must be more than zero and not above the batch quantity');

  await db.sequelize.transaction(async (t) => {
    const patch = {};
    if (def.to) patch.status = def.to;
    if (newLocation) patch.location = newLocation.slice(0, 120);
    if (Object.keys(patch).length) await batch.update(patch, { transaction: t });
    if (action === 'inspect') {
      const cond = condition && (await db.WarehouseTag.findOne({ where: { id: condition, tenant_id: tenantId, tag_group: 'condition' }, transaction: t }));
      if (cond) await db.WarehouseBatchTag.findOrCreate({ where: { batch_id: batch.id, tag_id: cond.id }, transaction: t });
      await swapConditionTag(tenantId, batch.id, cond?.name || 'inspected', t);
    }
    await logMovement(tenantId, batch.id, {
      action,
      quantity: qty,
      from_status: b.status,
      to_status: def.to || b.status,
      from_location: b.location,
      to_location: newLocation || b.location,
      notes: String(notes || '').trim() || null,
    }, user?.id, t);
  });
  return getById(tenantId, id);
};

const userName = (u) => [u?.first_name, u?.last_name].filter(Boolean).join(' ') || u?.email || 'the technician';

/** Active users with the IT Technician role: who a batch can be handed over to. */
const listTechnicians = async (tenantId) => {
  const rows = await db.User.findAll({
    where: { tenant_id: tenantId, status: 'active' },
    include: [{ model: db.Role, as: 'role', where: { name: 'it_technician' }, attributes: ['id', 'name'], required: true }],
    attributes: ['id', 'first_name', 'last_name', 'email'],
    order: [['first_name', 'ASC']],
  });
  return rows.map((u) => ({ id: u.id, name: userName(u), email: u.email }));
};

/**
 * Operations hand material over to an IT Technician. `quantity` is how much of the batch goes (all of it when left out).
 * Part of a batch becomes its own child batch that is handed over; the rest stays with operations.
 */
const handover = async (tenantId, id, user, body) => {
  const { technicianId, notes } = body || {};
  if (!technicianId) throw ApiError.badRequest('Choose the IT Technician');
  const batch = await loadBatch(tenantId, id);
  await assertNotHandedOver(tenantId, batch, user);
  if (batch.handover_to) throw ApiError.badRequest('This material is already handed over');
  if (FINAL.includes(batch.status)) throw ApiError.badRequest('This material has reached its final outcome and cannot be handed over');
  const techs = await listTechnicians(tenantId);
  const tech = techs.find((t) => Number(t.id) === Number(technicianId));
  if (!tech) throw ApiError.badRequest('Choose an active user with the IT Technician role');
  const note = String(notes || '').trim();

  const children = await db.WarehouseBatch.findAll({ where: { tenant_id: tenantId, parent_batch_id: batch.id }, attributes: ['id', 'quantity'] });
  const available = Math.max(0, Number(batch.quantity) - children.reduce((s, c) => s + (Number(c.quantity) || 0), 0));
  const raw = body?.quantity;
  const qty = raw === undefined || raw === null || raw === '' ? available : Number(raw);
  if (!(qty > 0)) throw ApiError.badRequest('Enter how much to hand over');
  if (qty > available + 0.0001) throw ApiError.badRequest(`Only ${available} ${batch.unit_of_measure || ''} of this batch is still with operations`.trim());
  const whole = !children.length && Math.abs(qty - Number(batch.quantity)) < 0.0001;

  let target = batch;
  await db.sequelize.transaction(async (t) => {
    if (whole) {
      await batch.update({ handover_to: tech.id, handover_at: new Date(), handover_by: user?.id || null }, { transaction: t });
    } else {
      const seq = children.length + 1;
      const child = await db.WarehouseBatch.create({
        tenant_id: tenantId,
        batch_code: `${batch.batch_code}-${String.fromCharCode(64 + ((seq - 1) % 26) + 1)}${seq > 26 ? Math.ceil(seq / 26) : ''}`,
        receipt_code: batch.receipt_code,
        parent_batch_id: batch.id,
        grn_id: batch.grn_id,
        grn_item_id: batch.grn_item_id,
        deal_id: batch.deal_id,
        customer_name: batch.customer_name,
        item_name: batch.item_name,
        quantity: qty,
        unit_of_measure: batch.unit_of_measure,
        status: batch.status,
        location: batch.location,
        for_it_technician: true,
        handover_to: tech.id,
        handover_at: new Date(),
        handover_by: user?.id || null,
        received_at: batch.received_at,
        created_by: user?.id || null,
      }, { transaction: t });
      const tagRows = (await db.WarehouseBatchTag.findAll({ where: { batch_id: batch.id }, transaction: t })).map((x) => ({ batch_id: child.id, tag_id: x.tag_id }));
      if (tagRows.length) await db.WarehouseBatchTag.bulkCreate(tagRows, { ignoreDuplicates: true, transaction: t });
      await logMovement(tenantId, child.id, { action: 'created_by_split', quantity: qty, from_status: batch.status, to_status: batch.status, to_location: child.location, notes: `Split from ${batch.batch_code} for handover` }, user?.id, t);
      await logMovement(tenantId, batch.id, { action: 'split', quantity: qty, notes: `${qty} ${batch.unit_of_measure || ''} to ${child.batch_code} (handed over)`.trim() }, user?.id, t);
      target = child;
    }
    await logMovement(tenantId, target.id, { action: 'handed_over', quantity: qty, notes: `Handed over to ${tech.name}${note ? `: ${note}` : ''}` }, user?.id, t);
  });
  try {
    await require('./notification.service').createForUsers(tenantId, [tech.id], {
      type: 'warehouse_handover',
      title: 'E-waste handed over to you',
      message: `${target.batch_code} · ${batch.item_name} (${Number(qty).toLocaleString()} ${batch.unit_of_measure || ''}) was handed over to you by ${userName(user)}.${note ? ` Note: ${note}` : ''}`.replace(/\s+\./, '.'),
      entityType: 'warehouse_batch',
      entityId: target.id,
    });
  } catch (e) { /* a missed notification must not undo the handover */ }
  return getById(tenantId, id);
};

/** Split a batch into groups (e.g. 40 refurbishable, 45 for dismantling, 15 recyclable); each group is a child batch linked to the original. */
const split = async (tenantId, id, user, groups) => {
  const batch = await loadBatch(tenantId, id);
  await assertNotHandedOver(tenantId, batch, user);
  if (!Array.isArray(groups) || !groups.length) throw ApiError.badRequest('Add at least one group');
  const children = await db.WarehouseBatch.findAll({ where: { tenant_id: tenantId, parent_batch_id: batch.id }, attributes: ['id', 'quantity', 'batch_code'] });
  const allocated = children.reduce((s, c) => s + Number(c.quantity), 0);
  const remaining = Number(batch.quantity) - allocated;
  const parsed = groups.map((g) => ({ category: g.category, quantity: Number(g.quantity), location: String(g.location || '').trim() || null }));
  for (const g of parsed) {
    if (!CATEGORIES[g.category]) throw ApiError.badRequest('Choose a category for every group');
    if (!(g.quantity > 0)) throw ApiError.badRequest('Every group needs a quantity above zero');
  }
  const total = parsed.reduce((s, g) => s + g.quantity, 0);
  if (total > remaining + 0.0001) throw ApiError.badRequest(`The groups add up to ${total} but only ${remaining} ${batch.unit_of_measure || ''} is left to assign`.trim());

  await db.sequelize.transaction(async (t) => {
    const pendingTag = await tagByName(tenantId, 'Pending Inspection', t);
    // A split group has been looked at, so it does not inherit the pending-inspection tag.
    const parentTags = (await db.WarehouseBatchTag.findAll({ where: { batch_id: batch.id }, transaction: t })).filter((x) => !pendingTag || x.tag_id !== pendingTag.id);
    let seq = children.length;
    for (const g of parsed) {
      seq += 1;
      const cat = CATEGORIES[g.category];
      const child = await db.WarehouseBatch.create({
        tenant_id: tenantId,
        batch_code: `${batch.batch_code}-${String.fromCharCode(64 + ((seq - 1) % 26) + 1)}${seq > 26 ? Math.ceil(seq / 26) : ''}`,
        receipt_code: batch.receipt_code,
        parent_batch_id: batch.id,
        grn_id: batch.grn_id,
        grn_item_id: batch.grn_item_id,
        deal_id: batch.deal_id,
        customer_name: batch.customer_name,
        item_name: batch.item_name,
        quantity: g.quantity,
        unit_of_measure: batch.unit_of_measure,
        status: cat.status,
        location: g.location || batch.location,
        handling_category: g.category,
        received_at: batch.received_at,
        created_by: user?.id || null,
      }, { transaction: t });
      const tagRows = parentTags.map((pt) => ({ batch_id: child.id, tag_id: pt.tag_id }));
      const catTag = await tagByName(tenantId, cat.tag, t);
      if (catTag) tagRows.push({ batch_id: child.id, tag_id: catTag.id });
      await db.WarehouseBatchTag.bulkCreate(tagRows, { ignoreDuplicates: true, transaction: t });
      await logMovement(tenantId, child.id, { action: 'created_by_split', quantity: g.quantity, from_status: batch.status, to_status: cat.status, to_location: child.location, notes: `Split from ${batch.batch_code}: ${cat.label}` }, user?.id, t);
      await logMovement(tenantId, batch.id, { action: 'split', quantity: g.quantity, notes: `${g.quantity} ${batch.unit_of_measure || ''} to ${child.batch_code} (${cat.label})`.trim() }, user?.id, t);
    }
    // The pending-inspection tag and status leave the original once all of it has been assigned.
    if (Math.abs(total - remaining) < 0.0001 && batch.status === 'inspection_pending') {
      await batch.update({ status: 'inspected' }, { transaction: t });
      await swapConditionTag(tenantId, batch.id, 'inspected', t);
      await logMovement(tenantId, batch.id, { action: 'inspect', from_status: 'inspection_pending', to_status: 'inspected', notes: 'Fully segregated into child batches' }, user?.id, t);
    }
  });
  return getById(tenantId, id);
};

/** Customers and locations that exist on the batches this user may see, for the filter dropdowns. */
const filterOptions = async (tenantId, typeIds = null) => {
  const rows = await db.WarehouseBatch.findAll({ where: { tenant_id: tenantId, ...typeLimitWhere(typeIds) }, attributes: ['customer_name', 'location'], raw: true });
  const facilities = await db.StorageFacility.findAll({ where: { tenant_id: tenantId, is_active: true }, attributes: ['name'], raw: true });
  const sorted = (list) => [...new Set(list.filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b)));
  return {
    customers: sorted(rows.map((r) => r.customer_name)),
    locations: sorted([...facilities.map((f) => f.name), ...rows.map((r) => r.location)]),
  };
};

const summary = async (tenantId, typeIds = null) => {
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const lim = typeLimitWhere(typeIds);
  const byStatus = await db.WarehouseBatch.findAll({
    where: { tenant_id: tenantId, parent_batch_id: null, ...lim }, attributes: ['status', [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'n']], group: ['status'], raw: true,
  });
  const [receivedToday, pendingInspection, inStock, soldThisMonth] = await Promise.all([
    db.WarehouseBatch.count({ where: { tenant_id: tenantId, parent_batch_id: null, received_at: { [Op.gte]: dayStart }, ...lim } }),
    db.WarehouseBatch.count({ where: { tenant_id: tenantId, status: 'inspection_pending', ...lim } }),
    db.WarehouseBatch.count({ where: { tenant_id: tenantId, parent_batch_id: null, status: { [Op.notIn]: FINAL }, ...lim } }),
    db.WarehouseMovement.count({ where: { tenant_id: tenantId, action: 'sell', created_at: { [Op.gte]: new Date(dayStart.getFullYear(), dayStart.getMonth(), 1) }, ...(typeIds ? { [Op.and]: [db.sequelize.literal(`\`WarehouseMovement\`.\`batch_id\` IN (SELECT id FROM warehouse_batches WHERE grn_item_id IN (${itemsOfTypes(typeIds)}))`)] } : {}) } }),
  ]);
  const blockedRows = await db.sequelize.query(
    'SELECT COUNT(DISTINCT bt.batch_id) AS n FROM warehouse_batch_tags bt JOIN warehouse_tags t ON t.id = bt.tag_id JOIN warehouse_batches b ON b.id = bt.batch_id WHERE t.blocks_processing = 1 AND b.tenant_id = ?' + (typeIds ? ` AND b.grn_item_id IN (${itemsOfTypes(typeIds)})` : ''),
    { replacements: [tenantId], type: db.sequelize.QueryTypes.SELECT }
  );
  const byLocation = await db.WarehouseBatch.findAll({
    where: { tenant_id: tenantId, status: { [Op.notIn]: FINAL }, ...lim }, attributes: ['location', [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'n']], group: ['location'], raw: true,
  });
  return {
    receivedToday,
    pendingInspection,
    inStock,
    soldThisMonth,
    blocked: Number(blockedRows[0]?.n || 0),
    byStatus: byStatus.map((r) => ({ status: r.status, label: STATUSES[r.status] || r.status, count: Number(r.n) })),
    byLocation: byLocation.map((r) => ({ location: r.location || 'No location', count: Number(r.n) })),
  };
};

/** Why a batch cannot leave the warehouse for this kind of outbound (null = it can). */
const leaveBlocker = (decorated) => {
  if (['sold', 'transferred', 'disposed'].includes(decorated.status)) return 'Already ' + (STATUSES[decorated.status] || decorated.status).toLowerCase();
  if (decorated.blocked) return 'On hold (Customer Hold)';
  if (decorated.data_destruction_required && decorated.status !== 'destroyed') return 'Data destruction required first';
  return null;
};

/**
 * Takes `quantity` of a batch out of the warehouse (sold / disposed) and records it in the movement history.
 * The whole of an unsplit batch is marked itself; part of a batch becomes its own group so the rest stays available.
 * Groups stay one level deep: part of a split group becomes a sibling and the group is reduced.
 */
const takeOut = async (tenantId, batchId, quantity, { status, action, notes, userId, transaction }) => {
  const batch = await db.WarehouseBatch.findOne({ where: { id: batchId, tenant_id: tenantId }, include: [tagInclude], transaction });
  if (!batch) throw ApiError.notFound('Batch not found');
  const children = await db.WarehouseBatch.findAll({ where: { tenant_id: tenantId, parent_batch_id: batch.id }, attributes: ['id', 'quantity'], transaction });
  const free = Number(batch.quantity) - children.reduce((sum, c) => sum + Number(c.quantity), 0);
  const qty = Number(quantity);
  if (!(qty > 0) || qty > free + 0.0001) throw ApiError.badRequest(`Only ${free} ${batch.unit_of_measure || ''} of ${batch.batch_code} is available`);
  const before = batch.status;

  if (!children.length && Math.abs(qty - Number(batch.quantity)) < 0.0001) {
    await batch.update({ status }, { transaction });
    await logMovement(tenantId, batch.id, { action, quantity: qty, from_status: before, to_status: status, from_location: batch.location, to_location: batch.location, notes }, userId, transaction);
    return batch.id;
  }

  const parentId = batch.parent_batch_id || batch.id;
  const parent = batch.parent_batch_id ? await db.WarehouseBatch.findOne({ where: { id: parentId, tenant_id: tenantId }, transaction }) : batch;
  const siblings = await db.WarehouseBatch.count({ where: { tenant_id: tenantId, parent_batch_id: parentId }, transaction });
  const seq = siblings + 1;
  const child = await db.WarehouseBatch.create({
    tenant_id: tenantId,
    batch_code: `${parent.batch_code}-${String.fromCharCode(64 + ((seq - 1) % 26) + 1)}${seq > 26 ? Math.ceil(seq / 26) : ''}`,
    receipt_code: batch.receipt_code, parent_batch_id: parentId, grn_id: batch.grn_id, grn_item_id: batch.grn_item_id,
    deal_id: batch.deal_id, customer_name: batch.customer_name, item_name: batch.item_name, quantity: qty,
    unit_of_measure: batch.unit_of_measure, status, location: batch.location, handling_category: batch.handling_category,
    received_at: batch.received_at, created_by: userId || null,
  }, { transaction });
  const tags = await db.WarehouseBatchTag.findAll({ where: { batch_id: batch.id }, transaction });
  if (tags.length) await db.WarehouseBatchTag.bulkCreate(tags.map((t) => ({ batch_id: child.id, tag_id: t.tag_id })), { ignoreDuplicates: true, transaction });
  if (batch.parent_batch_id) await batch.update({ quantity: Number(batch.quantity) - qty }, { transaction });
  await logMovement(tenantId, child.id, { action, quantity: qty, from_status: before, to_status: status, to_location: child.location, notes }, userId, transaction);
  await logMovement(tenantId, batch.id, { action: 'split', quantity: qty, notes: `${qty} ${batch.unit_of_measure || ''} to ${child.batch_code}: ${notes}` }, userId, transaction);
  return child.id;
};

module.exports = {
  takeOut, leaveBlocker, decorate, tagInclude,
  STATUSES, CATEGORIES, ACTIONS, TAG_GROUPS,
  listTags, createTag, createForGrn, backfillFromGrns, list, getById, scan, addTag, removeTag, performAction, split, summary, assertBatchAccess, filterOptions,
  listTechnicians, handover,
};
