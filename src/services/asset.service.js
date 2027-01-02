/**
 * Assets: single units recorded one by one from a material tracking batch (e.g. the good laptops out of 100).
 * The batch quantity is not changed; a batch can never have more assets than units.
 */
const fs = require('fs');
const path = require('path');
const db = require('../models');
const config = require('../config');
const ApiError = require('../utils/apiError');
const warehouse = require('./warehouse.service');

const { Op } = db.Sequelize;

const STATUSES = { in_stock: 'In stock', reserved: 'Reserved', sold: 'Sold', scrapped: 'Scrapped' };
const LOCKED = ['sold', 'scrapped'];
const GRADES = ['A', 'B', 'C', 'D'];
/** Grade D is e-waste that cannot be sold: it is not offered for sale and cannot go on a sale outbound. */
const NOT_FOR_SALE = ['D'];
const CLOSED_BATCH = ['sold', 'transferred', 'disposed', 'destroyed'];
/** Weight / volume units cannot be counted one by one. */
const BULK_UOM = /^(kg|kgs|kilo\w*|g|gm|gms|gram\w*|t|ton|tons|tonne\w*|mt|lb|lbs|pound\w*|l|ltr|lit(re|er)\w*|m3|cbm)$/i;
const DEFAULT_SPEC_LABELS = ['CPU', 'RAM', 'Storage', 'Screen size', 'Operating system', 'Graphics', 'Battery health', 'Keyboard', 'Charger included', 'IMEI', 'Colour'];

const clean = (v, max) => {
  const s = String(v ?? '').trim();
  return s ? s.slice(0, max) : null;
};

const cleanSpecs = (specs) => (Array.isArray(specs) ? specs : [])
  .map((s) => ({ label: clean(s?.label, 60), value: clean(s?.value, 255) }))
  .filter((s) => s.label && s.value)
  .slice(0, 40);

const fields = (body) => {
  const out = {};
  if (body.itemName !== undefined) out.item_name = clean(body.itemName, 255);
  if (body.make !== undefined) out.make = clean(body.make, 255);
  if (body.model !== undefined) out.model = clean(body.model, 255);
  if (body.serialNumber !== undefined) out.serial_number = clean(body.serialNumber, 120);
  if (body.conditionGrade !== undefined) out.condition_grade = GRADES.includes(body.conditionGrade) ? body.conditionGrade : null;
  if (body.location !== undefined) out.location = clean(body.location, 120);
  if (body.specs !== undefined) out.specs = cleanSpecs(body.specs);
  if (body.notes !== undefined) out.notes = clean(body.notes, 5000);
  return out;
};

const logEvent = (tenantId, assetId, action, notes, userId, transaction) => db.AssetEvent.create(
  { tenant_id: tenantId, asset_id: assetId, action, notes: notes || null, user_id: userId || null },
  { transaction }
);

/** A user limited to some material types (Roles > Data scope) only sees assets of those types. */
const scoped = (tenantId, typeIds) => ({ tenant_id: tenantId, ...(typeIds ? { material_type_id: typeIds } : {}) });

const findOwn = async (tenantId, id, typeIds, options = {}) => {
  const asset = await db.Asset.findOne({ where: { ...scoped(tenantId, typeIds), id }, ...options });
  if (!asset) throw ApiError.notFound('Asset not found');
  return asset;
};

const listInclude = [
  { model: db.WarehouseBatch, as: 'batch', attributes: ['id', 'batch_code', 'customer_name'], required: false },
  { model: db.Grn, as: 'grn', attributes: ['id', 'grn_number'], required: false },
  { model: db.MaterialType, as: 'materialType', attributes: ['id', 'display_name', 'value'], required: false },
  { model: db.Company, as: 'buyer', attributes: ['id', 'company_name'], required: false },
  { model: db.Outbound, as: 'outbound', attributes: ['id', 'outbound_number', 'gatepass_number'], required: false },
];

const list = async (tenantId, filters = {}, typeIds = null) => {
  const where = scoped(tenantId, typeIds);
  const and = [];
  if (STATUSES[filters.status]) where.status = filters.status;
  if (GRADES.includes(filters.grade)) where.condition_grade = filters.grade;
  if (filters.materialTypeId) and.push({ material_type_id: Number(filters.materialTypeId) });
  if (filters.grnId) where.grn_id = Number(filters.grnId);
  if (filters.batchId) where.warehouse_batch_id = Number(filters.batchId);
  const term = String(filters.search || '').trim();
  if (term) {
    const s = `%${term}%`;
    const esc = db.sequelize.escape(s);
    and.push({
      [Op.or]: [
        ...['asset_code', 'item_name', 'make', 'model', 'serial_number', 'location', 'specs'].map((c) => ({ [c]: { [Op.like]: s } })),
        { warehouse_batch_id: { [Op.in]: db.sequelize.literal(`(SELECT id FROM warehouse_batches WHERE tenant_id = ${Number(tenantId)} AND (batch_code LIKE ${esc} OR customer_name LIKE ${esc}))`) } },
        { grn_id: { [Op.in]: db.sequelize.literal(`(SELECT id FROM grns WHERE tenant_id = ${Number(tenantId)} AND grn_number LIKE ${esc})`) } },
      ],
    });
  }
  if (and.length) where[Op.and] = and;
  const { count, rows } = await db.Asset.findAndCountAll({
    where, include: listInclude, offset: filters.offset, limit: filters.limit, order: [['id', 'DESC']],
  });
  // Status counts ignore the status filter so the summary tiles stay useful while one is selected.
  const countWhere = { ...where };
  delete countWhere.status;
  const grouped = await db.Asset.findAll({
    where: countWhere, attributes: ['status', [db.sequelize.fn('COUNT', db.sequelize.col('id')), 'n']], group: ['status'], raw: true,
  });
  const byStatus = Object.fromEntries(Object.keys(STATUSES).map((k) => [k, 0]));
  grouped.forEach((g) => { byStatus[g.status] = Number(g.n); });
  return { assets: rows.map((r) => r.get({ plain: true })), total: count, summary: { byStatus } };
};

const getById = async (tenantId, id, typeIds = null) => {
  const asset = await findOwn(tenantId, id, typeIds, {
    include: [
      ...listInclude,
      { model: db.AssetPhoto, as: 'photos', required: false },
      { model: db.AssetEvent, as: 'events', required: false, include: [{ model: db.User, as: 'user', attributes: ['id', 'first_name', 'last_name'], required: false }] },
    ],
    order: [[{ model: db.AssetPhoto, as: 'photos' }, 'id', 'ASC'], [{ model: db.AssetEvent, as: 'events' }, 'id', 'DESC']],
  });
  return asset.get({ plain: true });
};

/** How many more units of this batch can still be recorded, and why not when none can. */
const batchRoom = async (batch, transaction) => {
  const children = await db.WarehouseBatch.findAll({ where: { parent_batch_id: batch.id }, attributes: ['id', 'quantity'], raw: true, transaction });
  const own = await db.Asset.count({ where: { warehouse_batch_id: batch.id }, transaction });
  const inGroups = children.length ? await db.Asset.count({ where: { warehouse_batch_id: children.map((c) => c.id) }, transaction }) : 0;
  const quantity = Number(batch.quantity) || 0;
  const assigned = children.reduce((n, c) => n + (Number(c.quantity) || 0), 0);
  const room = Math.max(0, Math.floor(quantity - assigned - own));
  let reason = null;
  if (BULK_UOM.test(String(batch.unit_of_measure || '').trim())) reason = 'This batch is measured by weight or volume, so single units cannot be recorded.';
  else if (CLOSED_BATCH.includes(batch.status)) reason = 'This material has already left stock.';
  else if (!room && assigned > 0 && assigned >= quantity) reason = 'All units of this batch are in split groups. Record assets from the groups.';
  else if (!room && assigned > 0) reason = 'The units not in a split group are all recorded. Open a group below to record its units.';
  else if (!room) reason = 'Every unit of this batch is already recorded.';
  return { recorded: own + inGroups, own, quantity, room, unit: batch.unit_of_measure, canRecord: !reason, reason };
};

const forBatch = async (tenantId, batchId, typeIds = null) => {
  await warehouse.assertBatchAccess(tenantId, batchId, typeIds);
  const batch = await db.WarehouseBatch.findOne({ where: { id: batchId, tenant_id: tenantId } });
  if (!batch) throw ApiError.notFound('Batch not found');
  const children = await db.WarehouseBatch.findAll({ where: { parent_batch_id: batch.id }, attributes: ['id'], raw: true });
  const assets = await db.Asset.findAll({
    where: { tenant_id: tenantId, warehouse_batch_id: [batch.id, ...children.map((c) => c.id)] },
    include: listInclude, order: [['id', 'DESC']],
  });
  const item = batch.grn_item_id ? await db.GrnItem.findOne({ where: { id: batch.grn_item_id }, attributes: ['make', 'model', 'serial_number'] }) : null;
  return {
    ...(await batchRoom(batch)),
    assets: assets.map((a) => a.get({ plain: true })),
    // The GRN line carries one serial number for the whole line, so it is only suggested for a single unit.
    prefill: {
      itemName: batch.item_name,
      make: item?.make || '',
      model: item?.model || '',
      serialNumber: Number(batch.quantity) === 1 ? item?.serial_number || '' : '',
      location: batch.location || '',
    },
  };
};

const nextCode = async (tenantId, transaction) => {
  const [rows] = await db.sequelize.query(
    "SELECT COALESCE(MAX(CAST(SUBSTRING(asset_code, 7) AS UNSIGNED)), 0) AS n FROM assets WHERE tenant_id = ? AND asset_code LIKE 'ASSET-%'",
    { replacements: [tenantId], transaction }
  );
  return `ASSET-${Number(rows[0].n) + 1}`;
};

const create = async (tenantId, batchId, body, user, typeIds = null) => {
  await warehouse.assertBatchAccess(tenantId, batchId, typeIds);
  const attempt = () => db.sequelize.transaction(async (transaction) => {
    // Locking the batch row makes two people recording at once wait for each other.
    const batch = await db.WarehouseBatch.findOne({ where: { id: batchId, tenant_id: tenantId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!batch) throw ApiError.notFound('Batch not found');
    const room = await batchRoom(batch, transaction);
    if (!room.canRecord) throw ApiError.badRequest(room.reason);
    const item = batch.grn_item_id ? await db.GrnItem.findOne({ where: { id: batch.grn_item_id }, attributes: ['material_type_id'], transaction }) : null;
    const data = fields(body);
    const asset = await db.Asset.create({
      ...data,
      item_name: data.item_name || batch.item_name,
      tenant_id: tenantId,
      asset_code: await nextCode(tenantId, transaction),
      warehouse_batch_id: batch.id,
      grn_id: batch.grn_id,
      grn_item_id: batch.grn_item_id,
      material_type_id: item?.material_type_id || null,
      status: 'in_stock',
      created_by: user?.id || null,
    }, { transaction });
    await logEvent(tenantId, asset.id, 'created', `Recorded from ${batch.batch_code}`, user?.id, transaction);
    return asset.id;
  });
  let id;
  try {
    id = await attempt();
  } catch (e) {
    // Another batch took the same number at the same moment: take the next one.
    if (e.name !== 'SequelizeUniqueConstraintError') throw e;
    id = await attempt();
  }
  return getById(tenantId, id);
};

const LABELS = { item_name: 'item', make: 'make', model: 'model', serial_number: 'serial number', condition_grade: 'grade', location: 'location', specs: 'configuration', notes: 'notes' };

const update = async (tenantId, id, body, user, typeIds = null) => {
  const asset = await findOwn(tenantId, id, typeIds);
  let data = fields(body);
  if (LOCKED.includes(asset.status)) data = data.notes === undefined ? {} : { notes: data.notes };
  if (data.item_name === null) delete data.item_name;
  const changed = Object.keys(data).filter((k) => JSON.stringify(asset.get(k) ?? null) !== JSON.stringify(data[k] ?? null));
  if (changed.length) {
    asset.set({ ...data, updated_by: user?.id || null });
    await asset.save();
    await logEvent(tenantId, asset.id, 'updated', `Changed ${changed.map((k) => LABELS[k]).join(', ')}`, user?.id);
  }
  return getById(tenantId, id);
};

/** Why this asset cannot be sold (null = it can). */
const saleBlocker = (asset) => {
  if (!asset.condition_grade) return 'Set the condition grade (A, B or C) before selling this asset.';
  if (NOT_FOR_SALE.includes(asset.condition_grade)) return 'Grade D items are not eligible for sale.';
  if (asset.status === 'sold') return 'This asset is already sold.';
  if (asset.status === 'scrapped') return 'A scrapped asset cannot be sold.';
  return null;
};

const money = (v) => Math.round((Number(v) || 0) * 100) / 100;

/**
 * Changes an asset's status. Selling needs a price and the buyer; they are kept on the asset and show in the sales report.
 * sale = { price, buyerCompanyId, soldAt?, currency? }
 */
const setStatus = async (tenantId, id, status, note, user, typeIds = null, sale = null) => {
  if (!STATUSES[status]) throw ApiError.badRequest('Choose a valid status');
  const asset = await findOwn(tenantId, id, typeIds);
  if (asset.status === status) return getById(tenantId, id);
  const from = STATUSES[asset.status];
  const patch = { status, updated_by: user?.id || null };
  let detail = '';
  if (status === 'sold') {
    const blocker = saleBlocker(asset);
    if (blocker) throw ApiError.badRequest(blocker);
    const price = money(sale?.price);
    if (!(price > 0)) throw ApiError.badRequest('Enter the sale price');
    const buyer = sale?.buyerCompanyId ? await db.Company.findOne({ where: { id: Number(sale.buyerCompanyId), tenant_id: tenantId }, attributes: ['id', 'company_name'] }) : null;
    if (!buyer) throw ApiError.badRequest('Select the buyer');
    const soldAt = sale?.soldAt ? new Date(sale.soldAt) : new Date();
    if (Number.isNaN(soldAt.getTime())) throw ApiError.badRequest('The sale date is not valid');
    Object.assign(patch, { sale_price: price, sale_currency: clean(sale?.currency, 10) || 'AED', buyer_company_id: buyer.id, sold_at: soldAt, sold_by: user?.id || null, outbound_id: null });
    detail = ` to ${buyer.company_name} for ${patch.sale_currency} ${price}`;
  } else if (asset.status === 'sold') {
    if (asset.outbound_id) throw ApiError.badRequest('This asset was sold on an outbound gatepass, so its status cannot be changed here.');
    Object.assign(patch, { sale_price: null, sale_currency: null, buyer_company_id: null, sold_at: null, sold_by: null });
  }
  await asset.update(patch);
  await logEvent(tenantId, asset.id, 'status', `${from} → ${STATUSES[status]}${detail}${clean(note, 500) ? `: ${clean(note, 500)}` : ''}`, user?.id);
  return getById(tenantId, id);
};

/** Assets that operations can put on a sale outbound: in stock, graded A-C and not already on another open outbound. */
const eligibleForSale = async (tenantId, { search, excludeOutboundId } = {}) => {
  const term = String(search || '').trim();
  const where = { tenant_id: tenantId, status: 'in_stock', condition_grade: { [Op.in]: GRADES.filter((g) => !NOT_FOR_SALE.includes(g)) } };
  const and = [db.sequelize.literal(`\`Asset\`.\`id\` NOT IN (SELECT i.asset_id FROM outbound_items i JOIN outbounds o ON o.id = i.outbound_id WHERE o.status = 'pending_outbound' AND i.asset_id IS NOT NULL AND o.id <> ${Number(excludeOutboundId) || 0})`)];
  if (term) {
    const s = `%${term}%`;
    and.push({ [Op.or]: ['asset_code', 'item_name', 'make', 'model', 'serial_number', 'location'].map((c) => ({ [c]: { [Op.like]: s } })) });
  }
  const rows = await db.Asset.findAll({
    where: { ...where, [Op.and]: and },
    include: [{ model: db.WarehouseBatch, as: 'batch', attributes: ['id', 'batch_code', 'customer_name', 'status'], required: false }, { model: db.Grn, as: 'grn', attributes: ['id', 'grn_number'], required: false }],
    order: [['id', 'DESC']], limit: 500,
  });
  return rows.map((r) => r.get({ plain: true })).filter((a) => !a.batch || !CLOSED_BATCH.includes(a.batch.status));
};

/** Marks assets sold when their outbound gatepass is issued (called inside the outbound transaction). */
const markSoldOnOutbound = async (tenantId, lines, { companyId, outboundId, currency, userId, transaction }) => {
  for (const line of lines) {
    const asset = await db.Asset.findOne({ where: { id: line.assetId, tenant_id: tenantId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!asset) throw ApiError.badRequest('An asset on this outbound no longer exists');
    const blocker = saleBlocker(asset);
    if (blocker) throw ApiError.badRequest(`${asset.asset_code}: ${blocker}`);
    const price = money(line.price);
    if (!(price > 0)) throw ApiError.badRequest(`Enter the sale price for ${asset.asset_code}`);
    await asset.update({ status: 'sold', sale_price: price, sale_currency: currency || 'AED', buyer_company_id: companyId, sold_at: new Date(), sold_by: userId || null, outbound_id: outboundId, updated_by: userId || null }, { transaction });
    await logEvent(tenantId, asset.id, 'status', `In stock → Sold on outbound for ${currency || 'AED'} ${price}`, userId, transaction);
  }
};

const SALES_SQL = `
  FROM assets a
  JOIN warehouse_batches b ON b.id = a.warehouse_batch_id
  LEFT JOIN outbounds o ON o.id = a.outbound_id
  LEFT JOIN companies bc ON bc.id = a.buyer_company_id
  LEFT JOIN deals d ON d.id = b.deal_id
  LEFT JOIN users sp ON sp.id = d.assigned_to
  LEFT JOIN users pb ON pb.id = COALESCE(o.created_by, a.sold_by)
 WHERE a.tenant_id = :tenantId AND a.status = 'sold'`;

const salesFilter = (tenantId, f = {}, typeIds = null) => {
  let sql = '';
  const rep = { tenantId };
  if (f.from) { sql += ' AND COALESCE(a.sold_at, o.completed_at, a.updated_at) >= :from'; rep.from = new Date(`${f.from}T00:00:00`); }
  if (f.to) { sql += ' AND COALESCE(a.sold_at, o.completed_at, a.updated_at) < :to'; rep.to = new Date(new Date(`${f.to}T00:00:00`).getTime() + 86400000); }
  if (f.buyerId) { sql += ' AND a.buyer_company_id = :buyerId'; rep.buyerId = Number(f.buyerId); }
  if (GRADES.includes(f.grade)) { sql += ' AND a.condition_grade = :grade'; rep.grade = f.grade; }
  if (typeIds) { sql += ` AND a.material_type_id IN (${(typeIds || []).map(Number).filter((n) => Number.isInteger(n) && n >= 0).join(',') || '0'})`; }
  const term = String(f.search || '').trim();
  if (term) {
    sql += ' AND (a.asset_code LIKE :s OR a.item_name LIKE :s OR a.make LIKE :s OR a.model LIKE :s OR a.serial_number LIKE :s OR bc.company_name LIKE :s OR b.customer_name LIKE :s OR o.gatepass_number LIKE :s)';
    rep.s = `%${term}%`;
  }
  return { sql, rep };
};

const fullName = (r, p) => [r[`${p}_first`], r[`${p}_last`]].filter(Boolean).join(' ') || null;

/** Sold assets with everything the sales report needs: date, sales person, pickup name, item, condition, buyer, gatepass, price, prepared by. */
const salesReport = async (tenantId, filters = {}, { typeIds = null, showMoney = true, all = false } = {}) => {
  const { sql, rep } = salesFilter(tenantId, filters, typeIds);
  const q = (text, r) => db.sequelize.query(text, { replacements: r, type: db.sequelize.QueryTypes.SELECT });
  const offset = all ? 0 : Number(filters.offset) || 0;
  const limit = all ? 5000 : Math.min(Number(filters.limit) || 20, 200);
  const rows = await q(`SELECT a.id, a.asset_code, a.item_name, a.make, a.model, a.serial_number, a.condition_grade, a.sale_price, a.sale_currency,
      COALESCE(a.sold_at, o.completed_at, a.updated_at) AS sold_date, a.buyer_company_id, bc.company_name AS buyer_name, b.customer_name AS pickup_name, b.batch_code,
      o.id AS outbound_id, o.outbound_number, o.gatepass_number, sp.first_name AS sp_first, sp.last_name AS sp_last, pb.first_name AS pb_first, pb.last_name AS pb_last
    ${SALES_SQL}${sql} ORDER BY COALESCE(a.sold_at, o.completed_at, a.updated_at) DESC, a.id DESC LIMIT ${limit} OFFSET ${offset}`, rep);
  const [{ n }] = await q(`SELECT COUNT(*) AS n ${SALES_SQL}${sql}`, rep);
  const totals = showMoney ? await q(`SELECT COALESCE(a.sale_currency, 'AED') AS currency, COUNT(*) AS units, SUM(a.sale_price) AS value ${SALES_SQL}${sql} GROUP BY COALESCE(a.sale_currency, 'AED')`, rep) : [];
  return {
    rows: rows.map((r) => ({
      id: r.id, assetCode: r.asset_code, date: r.sold_date, salesPerson: fullName(r, 'sp'), pickupName: r.pickup_name || null,
      itemName: r.item_name, make: r.make, model: r.model, serialNumber: r.serial_number, condition: r.condition_grade,
      buyerId: r.buyer_company_id, buyerName: r.buyer_name || null, gatepass: r.gatepass_number || null, outboundId: r.outbound_id, outboundNumber: r.outbound_number || null,
      price: showMoney ? (r.sale_price == null ? null : Number(r.sale_price)) : undefined, currency: showMoney ? (r.sale_currency || 'AED') : undefined,
      preparedBy: fullName(r, 'pb'), batchCode: r.batch_code,
    })),
    total: Number(n) || 0,
    totals: totals.map((t) => ({ currency: t.currency, units: Number(t.units), value: money(t.value) })),
    showMoney,
  };
};

const addPhotos = async (tenantId, id, files, user, typeIds = null) => {
  let asset;
  try {
    asset = await findOwn(tenantId, id, typeIds);
    if (!files.length) throw ApiError.badRequest('Choose at least one photo');
    if (files.some((f) => !String(f.mimetype).startsWith('image/'))) throw ApiError.badRequest('Only photos (JPG, PNG, WEBP, AVIF or GIF) can be added here.');
    const existing = await db.AssetPhoto.count({ where: { asset_id: asset.id } });
    if (existing + files.length > 20) throw ApiError.badRequest('An asset can have up to 20 photos.');
  } catch (e) {
    files.forEach((f) => fs.promises.unlink(f.path).catch(() => {}));
    throw e;
  }
  await db.AssetPhoto.bulkCreate(files.map((f) => ({
    tenant_id: tenantId,
    asset_id: asset.id,
    image_url: `/uploads/${path.relative(config.upload.path, f.path).replace(/\\/g, '/')}`,
    original_name: String(f.originalname).slice(0, 255),
    created_by: user?.id || null,
  })));
  await logEvent(tenantId, asset.id, 'photo', `Added ${files.length} photo${files.length > 1 ? 's' : ''}`, user?.id);
  return getById(tenantId, id);
};

const removePhoto = async (tenantId, id, photoId, user, typeIds = null) => {
  const asset = await findOwn(tenantId, id, typeIds);
  const photo = await db.AssetPhoto.findOne({ where: { id: photoId, asset_id: asset.id } });
  if (!photo) throw ApiError.notFound('Photo not found');
  await photo.destroy();
  fs.promises.unlink(path.join(config.upload.path, photo.image_url.replace(/^\/?uploads\//, ''))).catch(() => {});
  await logEvent(tenantId, asset.id, 'photo', 'Removed a photo', user?.id);
  return getById(tenantId, id);
};

/** Configuration labels already used, plus the common ones. */
const specLabels = async (tenantId) => {
  const rows = await db.Asset.findAll({ where: { tenant_id: tenantId }, attributes: ['id', 'specs'], order: [['id', 'DESC']], limit: 500 });
  const seen = new Map(DEFAULT_SPEC_LABELS.map((l) => [l.toLowerCase(), l]));
  rows.forEach((r) => (r.specs || []).forEach((s) => {
    if (s.label && !seen.has(s.label.toLowerCase())) seen.set(s.label.toLowerCase(), s.label);
  }));
  return [...seen.values()];
};

/** Code of the asset that already has this serial number, if any. */
const serialInUse = async (tenantId, serial, exceptId) => {
  const s = clean(serial, 120);
  if (!s || /^(n\/?a|none|-)$/i.test(s)) return null;
  const row = await db.Asset.findOne({
    where: { tenant_id: tenantId, serial_number: s, ...(exceptId ? { id: { [Op.ne]: Number(exceptId) } } : {}) },
    attributes: ['id', 'asset_code'],
  });
  return row ? row.asset_code : null;
};

// ── Excel / CSV import: many units of one batch in one go ──────────────────────────────────────────────
const IMPORT_LIMIT = 500;
/** Fixed columns (any of these header spellings). Every other column becomes a detail (spec) with the header as its label. */
const IMPORT_COLUMNS = {
  serialNumber: ['serial number', 'serial', 'serial no', 'serial no.', 's/n', 'sn'],
  conditionGrade: ['grade', 'condition', 'condition grade'],
  make: ['make', 'brand'],
  model: ['model'],
  itemName: ['item', 'item name'],
  location: ['location', 'storage facility'],
  notes: ['notes', 'note', 'remarks'],
};

/** The Excel template: one sheet to fill in (with an example row) and one with the rules. */
// Rows of the sample file: different products in one sheet, each filling only the columns that apply to it.
const SAMPLE_COLUMNS = ['Serial number', 'Grade', 'Item', 'Make', 'Model', 'Location', 'CPU', 'RAM', 'Storage', 'Screen size', 'Operating system', 'IMEI', 'Colour', 'Resolution', 'Ports', 'Notes'];
const SAMPLE_ROWS = [
  ['SAMPLE-LT-001', 'A', 'Laptop', 'Dell', 'Latitude 5520', '', 'Core i7-1185G7', '16 GB', '512 GB SSD', '15.6 inch', 'Windows 11 Pro', '', '', '', '', 'Like new, charger included'],
  ['SAMPLE-LT-002', 'B', 'Laptop', 'HP', 'EliteBook 840 G7', '', 'Core i5-10310U', '8 GB', '256 GB SSD', '14 inch', 'Windows 10 Pro', '', '', '', '', 'Light scratches on the lid'],
  ['SAMPLE-PH-003', 'B', 'Mobile phone', 'Apple', 'iPhone 12', '', '', '4 GB', '128 GB', '6.1 inch', '', '356938035643809', 'Black', '', '', 'Battery 84%'],
  ['SAMPLE-MN-004', 'B', 'Monitor', 'LG', '24MK600', '', '', '', '', '24 inch', '', '', 'Black', '1920x1080', 'HDMI, VGA', 'Stand missing'],
  ['SAMPLE-LT-005', 'C', 'Laptop', 'Lenovo', 'ThinkPad T480', '', 'Core i5-8350U', '8 GB', '256 GB SSD', '14 inch', '', '', '', '', '', 'Visible wear on the keyboard'],
  ['SAMPLE-TB-006', 'D', 'Tablet', 'Lenovo', 'Tab M10', '', '', '2 GB', '32 GB', '10.1 inch', '', '', 'Grey', '', '', 'Broken screen, not for sale'],
];

/** The upload sheet. `sample` gives a filled-in example (mixed products) to show the format; otherwise only the headings. */
const importTemplate = async (tenantId, sample = false) => {
  const XLSX = require('xlsx');
  const labels = await specLabels(tenantId);
  const head = sample ? SAMPLE_COLUMNS : ['Serial number', 'Grade', 'Make', 'Model', 'Item', 'Location', 'Notes', ...labels];
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(sample ? [head, ...SAMPLE_ROWS] : [head]);
  ws['!cols'] = head.map((h) => ({ wch: Math.max(14, h.length + 2) }));
  XLSX.utils.book_append_sheet(wb, ws, 'Assets');
  const rules = [
    ['How to fill this sheet'],
    ['One row = one unit (one laptop, one phone...). Different products can be in the same sheet: each row fills only the columns that apply to it and leaves the others empty.'],
    ['Serial number: required. Each serial can be used once, in the file and in the system.'],
    ['Grade: required. A, B, C or D. D is e-waste that cannot be sold.'],
    ['Make, Model, Item, Location, Notes: optional. Item and Location default to the batch.'],
    ['Every other column (CPU, RAM, ...) is saved as a detail of the unit. You can add your own columns; the header becomes the label.'],
    [`At most ${IMPORT_LIMIT} rows per file, and no more units than the batch still has room for.`],
    ['Photos cannot come from Excel: add them on each asset afterwards.'],
  ];
  const wr = XLSX.utils.aoa_to_sheet(rules);
  wr['!cols'] = [{ wch: 110 }];
  XLSX.utils.book_append_sheet(wb, wr, 'Rules');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};

const norm = (h) => String(h || '').trim().toLowerCase().replace(/\s+/g, ' ');

/** Read the file into plain rows: [{ row, serialNumber, conditionGrade, ..., specs: [{label,value}] }]. */
const readImportFile = (buffer) => {
  const XLSX = require('xlsx');
  let wb;
  try { wb = XLSX.read(buffer, { type: 'buffer' }); } catch (e) { throw ApiError.badRequest('This file could not be read. Use the Excel template (.xlsx) or a .csv file.'); }
  const ws = wb.Sheets[wb.SheetNames[0]];
  if (!ws) throw ApiError.badRequest('The file has no sheet.');
  const grid = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: false, blankrows: false });
  if (grid.length < 2) throw ApiError.badRequest('The file has no rows. Fill in the template and upload it again.');
  const header = grid[0].map((h) => String(h || '').trim());
  const fixed = {};
  const specCols = [];
  header.forEach((h, i) => {
    const n = norm(h);
    if (!n) return;
    const key = Object.keys(IMPORT_COLUMNS).find((k) => IMPORT_COLUMNS[k].includes(n));
    if (key && fixed[key] === undefined) fixed[key] = i; else if (!key) specCols.push({ i, label: h.slice(0, 60) });
  });
  if (fixed.serialNumber === undefined) throw ApiError.badRequest('There is no "Serial number" column. Use the Excel template.');
  if (fixed.conditionGrade === undefined) throw ApiError.badRequest('There is no "Grade" column. Use the Excel template.');
  return grid.slice(1).map((cells, idx) => {
    const get = (k) => (fixed[k] === undefined ? '' : String(cells[fixed[k]] ?? '').trim());
    return {
      row: idx + 2,
      serialNumber: get('serialNumber'),
      conditionGrade: get('conditionGrade').toUpperCase(),
      make: get('make'), model: get('model'), itemName: get('itemName'), location: get('location'), notes: get('notes'),
      specs: specCols.map((c) => ({ label: c.label, value: String(cells[c.i] ?? '').trim() })).filter((s) => s.value),
    };
  }).filter((r) => r.serialNumber || r.conditionGrade || r.make || r.model || r.itemName || r.location || r.notes || r.specs.length);
};

/**
 * Check a file against a batch (dryRun) or check and then record every unit. Nothing is recorded unless every row is valid.
 * Returns { rows: [{ row, serialNumber, conditionGrade, make, model, ok, errors[] }], total, valid, invalid, room, created }.
 */
const importAssets = async (tenantId, batchId, buffer, user, typeIds = null, dryRun = true) => {
  await warehouse.assertBatchAccess(tenantId, batchId, typeIds);
  const batch = await db.WarehouseBatch.findOne({ where: { id: batchId, tenant_id: tenantId } });
  if (!batch) throw ApiError.notFound('Batch not found');
  const room = await batchRoom(batch);
  if (!room.canRecord) throw ApiError.badRequest(room.reason);
  const rows = readImportFile(buffer);
  if (!rows.length) throw ApiError.badRequest('The file has no rows. Fill in the template and upload it again.');
  if (rows.length > IMPORT_LIMIT) throw ApiError.badRequest(`The file has ${rows.length} rows; the limit is ${IMPORT_LIMIT} per file. Split it and upload it in parts.`);

  const seen = new Map();
  const checked = [];
  for (const r of rows) {
    const errors = [];
    const serial = clean(r.serialNumber, 120);
    if (!serial) errors.push('Serial number is missing');
    else if (/^(n\/?a|none|-)$/i.test(serial)) errors.push('Serial number cannot be N/A');
    else {
      const key = serial.toLowerCase();
      if (seen.has(key)) errors.push(`Serial number is also on row ${seen.get(key)}`);
      else seen.set(key, r.row);
      const used = await serialInUse(tenantId, serial);
      if (used) errors.push(`Serial number is already recorded as ${used}`);
    }
    if (!GRADES.includes(r.conditionGrade)) errors.push('Grade must be A, B, C or D');
    if (String(r.serialNumber).length > 120) errors.push('Serial number is too long');
    checked.push({ ...r, errors });
  }
  if (rows.length > room.room) {
    checked.slice(room.room).forEach((r) => r.errors.push(`The batch only has room for ${room.room} more unit${room.room === 1 ? '' : 's'}`));
  }
  const invalid = checked.filter((r) => r.errors.length).length;
  const summary = {
    total: checked.length, valid: checked.length - invalid, invalid, room: room.room, created: 0,
    rows: checked.map((r) => ({ row: r.row, serialNumber: r.serialNumber, conditionGrade: r.conditionGrade, make: r.make, model: r.model, ok: !r.errors.length, errors: r.errors })),
  };
  if (dryRun || invalid) return summary;

  const codes = [];
  for (const r of checked) {
    try {
      const asset = await create(tenantId, batchId, { itemName: r.itemName || undefined, make: r.make, model: r.model, serialNumber: r.serialNumber, conditionGrade: r.conditionGrade, location: r.location || undefined, notes: r.notes, specs: r.specs }, user, typeIds);
      codes.push(asset.asset_code);
      summary.created += 1;
    } catch (e) {
      throw ApiError.badRequest(`Row ${r.row} could not be recorded (${e.message}). ${summary.created} unit${summary.created === 1 ? ' was' : 's were'} recorded before it; fix the file and upload the remaining rows.`);
    }
  }
  summary.codes = codes;
  return summary;
};

module.exports = { STATUSES, GRADES, NOT_FOR_SALE, saleBlocker, eligibleForSale, markSoldOnOutbound, salesReport, list, getById, forBatch, create, update, setStatus, addPhotos, removePhoto, specLabels, serialInUse, importTemplate, importAssets };
