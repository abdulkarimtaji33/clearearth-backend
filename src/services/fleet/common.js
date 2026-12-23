/** Shared helpers for the fleet services. */
const db = require('../../models');

const { Op } = db.Sequelize;

const clean = (v, max) => {
  const s = String(v ?? '').trim();
  return s ? s.slice(0, max) : null;
};

/** A number from user input (commas allowed), or null when blank / not a number. */
const num = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = parseFloat(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const isoDate = (v) => {
  if (!v) return null;
  const s = String(v).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
};

const today = () => new Date().toISOString().slice(0, 10);

/** Whole days from today to a date (negative = in the past). */
const daysUntil = (dateStr, from = today()) => {
  if (!dateStr) return null;
  const a = new Date(`${String(dateStr).slice(0, 10)}T12:00:00Z`).getTime();
  const b = new Date(`${from}T12:00:00Z`).getTime();
  return Math.round((a - b) / 86400000);
};

const addDays = (dateStr, n) => {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const addMonths = (dateStr, n) => {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
};

const logEvent = (tenantId, vehicleId, action, notes, userId, transaction) => db.VehicleEvent.create(
  { tenant_id: tenantId, vehicle_id: vehicleId, action, notes: notes || null, user_id: userId || null },
  { transaction }
);

const userName = (u) => (u ? [u.first_name, u.last_name].filter(Boolean).join(' ') || u.email || '' : '');

/** Light user shape used in lists. */
const userAttrs = ['id', 'first_name', 'last_name', 'email', 'phone'];

const uploadUrl = (config, file) => `/uploads/${require('path').relative(config.upload.path, file.path).replace(/\\/g, '/')}`;

module.exports = { db, Op, clean, num, round2, isoDate, today, daysUntil, addDays, addMonths, logEvent, userName, userAttrs, uploadUrl };
