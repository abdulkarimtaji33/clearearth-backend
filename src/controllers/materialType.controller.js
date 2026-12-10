const db = require('../models');
const ApiError = require('../utils/apiError');
const { asyncHandler } = require('../middlewares/errorHandler');

exports.getAll = async (req, res) => {
  const types = await db.MaterialType.findAll({
    where: { is_active: true },
    order: [['display_order', 'ASC'], ['display_name', 'ASC']],
    attributes: ['id', 'value', 'display_name', 'display_order'],
  });
  res.json({ success: true, data: types });
};

const slug = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

/** Adds a material type that every material type dropdown (GRN, deals, roles, filters) picks up. */
exports.create = asyncHandler(async (req, res) => {
  const name = String(req.body?.displayName || req.body?.display_name || '').trim().replace(/\s+/g, ' ');
  if (!name) throw ApiError.badRequest('Enter the material type name');
  if (name.length > 100) throw ApiError.badRequest('The material type name is too long (100 characters at most)');

  const existing = (await db.MaterialType.findAll({ attributes: ['id', 'value', 'display_name'] }))
    .find((m) => String(m.display_name).toLowerCase() === name.toLowerCase() || m.value === slug(name));
  if (existing) throw ApiError.conflict(`"${existing.display_name}" already exists. Select it from the list.`);

  const last = Number(await db.MaterialType.max('display_order')) || 0;
  const created = await db.MaterialType.create({ value: slug(name) || `type_${Date.now()}`, display_name: name, display_order: last + 1, is_active: true });
  res.status(201).json({ success: true, message: 'Material type added', data: { id: created.id, value: created.value, display_name: created.display_name, display_order: created.display_order } });
});
