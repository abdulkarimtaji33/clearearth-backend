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
const GRADES = ['A', 'B', 'C'];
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

const setStatus = async (tenantId, id, status, note, user, typeIds = null) => {
  if (!STATUSES[status]) throw ApiError.badRequest('Choose a valid status');
  const asset = await findOwn(tenantId, id, typeIds);
  if (asset.status !== status) {
    const from = STATUSES[asset.status];
    await asset.update({ status, updated_by: user?.id || null });
    await logEvent(tenantId, asset.id, 'status', `${from} → ${STATUSES[status]}${clean(note, 500) ? `: ${clean(note, 500)}` : ''}`, user?.id);
  }
  return getById(tenantId, id);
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

module.exports = { STATUSES, list, getById, forBatch, create, update, setStatus, addPhotos, removePhoto, specLabels, serialInUse };
