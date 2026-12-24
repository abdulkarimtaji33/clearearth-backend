/**
 * Fleet costs: fuel fills, service invoices and other costs (fines, Salik, parking, insurance, registration).
 * Every cost waits for Accounts. Approving it posts the ledger expense the same way work order expenses are posted.
 */
const fs = require('fs');
const path = require('path');
const config = require('../../config');
const ApiError = require('../../utils/apiError');
const {
  db, Op, clean, num, round2, isoDate, logEvent, userAttrs, userName, uploadUrl,
} = require('./common');
const notificationService = require('../notification.service');
const jeService = require('../journalEntry.service');
const paymentTxService = require('../paymentTransaction.service');
const { resolvePaymentAccount, resolveExpenseAccount, assertNotOverdrawn } = require('../../utils/paymentAccount');
const logger = require('../../utils/logger');

const KINDS = {
  fuel: { Model: () => db.VehicleFuelLog, dateCol: 'fuel_date', amountCol: 'total_amount', code: '5410', label: 'Fuel' },
  service: { Model: () => db.VehicleServiceRecord, dateCol: 'service_date', amountCol: 'total_amount', code: '5420', label: 'Service' },
  other: { Model: () => db.VehicleOtherCost, dateCol: 'cost_date', amountCol: 'amount', code: '5410', label: 'Other cost' },
};

const kindOf = (k) => {
  if (!KINDS[k]) throw ApiError.badRequest('Unknown fleet cost type');
  return KINDS[k];
};

const describe = (kind, r) => {
  if (kind === 'fuel') return `${Number(r.litres)} L fuel${r.station ? ` at ${r.station}` : ''}`;
  if (kind === 'service') return `${r.service_type}${r.workshop ? ` — ${r.workshop}` : ''}`;
  return `${r.category}${r.description ? ` — ${r.description}` : ''}`;
};

const defaultCode = (kind, r) => {
  if (kind === 'other' && /insurance|registration/i.test(r.category || '')) return '5430';
  if (kind === 'service' && /insurance|registration/i.test(r.service_type || '')) return '5430';
  return KINDS[kind].code;
};

const MONEY_KEYS = ['amount', 'vat_amount', 'total_amount', 'net_amount', 'price_per_litre', 'parts_cost', 'labour_cost'];

/** Notifies everyone who can approve in Accounts that a cost is waiting. */
const notifyAccounts = async (tenantId, kind, row, vehicle, userId) => {
  try {
    const ids = await notificationService.getUserIdsWithPermission(tenantId, 'accounting.update', { excludeAdmins: true });
    if (!ids.length) return;
    const amount = Number(row[KINDS[kind].amountCol]) || 0;
    await notificationService.createForUsers(tenantId, ids.filter((i) => i !== userId), {
      type: 'fleet_cost_submitted',
      title: 'Fleet cost waiting for approval',
      message: `${KINDS[kind].label}${vehicle ? ` for ${vehicle.code} (${vehicle.plate_number})` : ''}: ${describe(kind, row)}${amount ? ` — ${amount.toLocaleString(undefined, { maximumFractionDigits: 2 })}` : ''}.`,
      entityType: 'fleet_cost',
      entityId: row.id,
    });
  } catch (e) { logger.error(`Fleet: could not notify Accounts: ${e.message}`); }
};

const notifyCreator = async (tenantId, row, type, title, message) => {
  try {
    if (!row.created_by) return;
    await notificationService.createForUsers(tenantId, [row.created_by], { type, title, message, entityType: 'fleet_cost', entityId: row.id });
  } catch (e) { logger.error(`Fleet: could not notify the creator: ${e.message}`); }
};

const vehicleBrief = ['id', 'code', 'plate_number', 'plate_source', 'plate_code', 'make', 'model'];

/** Every cost of every kind in one list, newest first. */
const queue = async (tenantId, f = {}) => {
  const from = isoDate(f.from);
  const to = isoDate(f.to);
  const kinds = f.kind && KINDS[f.kind] ? [f.kind] : Object.keys(KINDS);
  const rows = [];
  for (const kind of kinds) {
    const K = KINDS[kind];
    const where = { tenant_id: tenantId };
    // Every status is loaded so the tiles above the list stay right while one status is selected; the list is filtered below.
    where.accounts_status = { [Op.ne]: 'draft' };
    if (f.vehicleId) where.vehicle_id = Number(f.vehicleId);
    if (from || to) where[K.dateCol] = { ...(from ? { [Op.gte]: from } : {}), ...(to ? { [Op.lte]: to } : {}) };
    const found = await K.Model().findAll({ where, include: [{ model: db.Vehicle, as: 'vehicle', attributes: vehicleBrief }, { model: db.User, as: 'creator', attributes: ['id', 'first_name', 'last_name'], required: false }], order: [[K.dateCol, 'DESC'], ['id', 'DESC']], limit: 1000 });
    found.map((r) => r.get({ plain: true })).forEach((r) => rows.push({
      kind, id: r.id, date: r[K.dateCol], description: describe(kind, r), amount: Number(r[K.amountCol]) || 0, vat: Number(r.vat_amount) || 0,
      status: r.accounts_status, rejectionReason: r.rejection_reason, expenseId: r.expense_id, approvedAt: r.approved_at,
      fileUrl: r.receipt_url || r.invoice_url || r.file_url || null, fileName: r.receipt_name || r.invoice_name || r.file_name || null,
      vehicle: r.vehicle, createdBy: userName(r.creator), reference: r.reference || null, category: r.category || r.service_type || 'Fuel', suggestedCode: defaultCode(kind, r),
    }));
  }
  const term = String(f.search || '').trim().toLowerCase();
  let out = rows;
  if (term) out = rows.filter((r) => [r.description, r.vehicle?.code, r.vehicle?.plate_number, r.category, r.reference, r.createdBy].some((x) => String(x || '').toLowerCase().includes(term)));
  out.sort((a, b) => String(b.date).localeCompare(String(a.date)) || b.id - a.id);
  const totals = { pending: 0, approved: 0, rejected: 0 };
  out.forEach((r) => { if (totals[r.status] != null) totals[r.status] += r.amount; });
  const counts = { pending: 0, approved: 0, rejected: 0 };
  out.forEach((r) => { if (counts[r.status] != null) counts[r.status] += 1; });
  if (['pending', 'approved', 'rejected'].includes(f.status)) out = out.filter((r) => r.status === f.status);
  const total = out.length;
  const page = out.slice(f.offset || 0, (f.offset || 0) + (f.limit || 25));
  // The chart of accounts row each cost normally goes to, so the approval form opens with it filled in.
  const codes = [...new Set(page.map((r) => r.suggestedCode))];
  const accounts = codes.length ? await db.ChartOfAccounts.findAll({ where: { tenant_id: tenantId, code: codes }, attributes: ['id', 'code'], raw: true }) : [];
  const idByCode = new Map(accounts.map((a) => [a.code, a.id]));
  return { rows: page.map((r) => ({ ...r, suggestedAccountId: idByCode.get(r.suggestedCode) || null })), total, totals, counts };
};

const loadPending = async (tenantId, kind, id, statuses = ['pending']) => {
  const K = kindOf(kind);
  const row = await K.Model().findOne({ where: { id, tenant_id: tenantId }, include: [{ model: db.Vehicle, as: 'vehicle', attributes: vehicleBrief }] });
  if (!row) throw ApiError.notFound('Cost not found');
  if (!statuses.includes(row.accounts_status)) throw ApiError.conflict(`This cost is already ${row.accounts_status}`);
  return { K, row };
};

const approve = async (tenantId, userId, kind, id, body = {}) => {
  const { K, row } = await loadPending(tenantId, kind, id);
  const { amount: amountOverride, expenseDate, paymentMethod, paidTo, notes, expenseAccountId, paidNow, paymentAccountId, confirmNegative } = body;
  if (!expenseDate) throw ApiError.badRequest('Enter the expense date');
  if (expenseAccountId == null || expenseAccountId === '') throw ApiError.badRequest('Select the expense account (expense head) to debit');
  await jeService.assertPostingDateOpen(tenantId, expenseDate);
  const amt = round2(amountOverride != null && amountOverride !== '' ? amountOverride : row[K.amountCol]);
  if (!Number.isFinite(amt) || amt <= 0) throw ApiError.badRequest('Enter a valid amount');
  const vat = Math.min(round2(row.vat_amount), amt);
  const net = round2(amt - vat);
  const expenseAccount = await resolveExpenseAccount(tenantId, { category: 'fleet', expenseAccountId });
  const isPaidNow = paidNow === true || paidNow === 'true';
  let payAcct = null;
  if (isPaidNow) {
    if (paymentAccountId == null || paymentAccountId === '') throw ApiError.badRequest('Select the bank / cash account the expense is paid from');
    payAcct = await resolvePaymentAccount(tenantId, { paymentMethod, paymentAccountId });
    await assertNotOverdrawn(tenantId, payAcct.accountId, amt, confirmNegative);
  }
  const payee = clean(paidTo, 255);
  const v = row.vehicle;
  const text = `Fleet ${K.label.toLowerCase()} — ${v ? `${v.code} ${v.plate_number}` : 'vehicle'}: ${describe(kind, row)}`;

  let expenseId;
  await db.sequelize.transaction(async (t) => {
    // Two Accounts users pressing Approve together must not post the cost twice: lock the row and look again.
    const locked = await K.Model().findOne({ where: { id, tenant_id: tenantId }, transaction: t, lock: t.LOCK.UPDATE });
    if (!locked || locked.accounts_status !== 'pending') throw ApiError.conflict('This cost was already handled by someone else');
    const exp = await db.Expense.create({
      tenant_id: tenantId, work_order_task_expense_id: null, category: 'fleet', amount: amt, net_amount: net, vat_amount: vat,
      vat_rate: net > 0 && vat > 0 ? round2((vat / net) * 100) : null,
      expense_date: expenseDate, paid_to: payee, payment_method: paymentMethod || null, notes: notes || text,
      reference: 'fleet', reference_id: `${kind}:${id}`, created_by: userId,
      payment_status: isPaidNow ? 'paid' : 'unpaid', paid_amount: isPaidNow ? amt : null, paid_at: isPaidNow ? expenseDate : null,
      expense_account_id: expenseAccount.accountId, attachment_path: row.receipt_url || row.invoice_url || row.file_url || null,
    }, { transaction: t });
    expenseId = exp.id;

    const lines = [{ accountId: expenseAccount.accountId, debit: net, credit: 0 }];
    if (vat > 0.005) lines.push({ accountId: await jeService.getSystemAccountId(tenantId, '1200'), debit: vat, credit: 0 });
    if (isPaidNow) {
      lines.push({ accountId: payAcct.accountId, debit: 0, credit: amt });
      const entryId = await jeService.createJournalEntry(tenantId, userId, { entryDate: expenseDate, description: `${text} (paid)`, sourceType: 'expense', sourceId: exp.id, paidTo: payee, lines }, t);
      const tx = await paymentTxService.createPaymentTransaction(tenantId, userId, {
        sourceType: 'expense', sourceId: exp.id, amount: amt, paymentMethod: paymentMethod || null, paymentAccountId: payAcct.accountId, paidTo: payee, paidAt: expenseDate,
      }, t);
      await tx.update({ journal_entry_id: entryId }, { transaction: t });
    } else {
      lines.push({ accountId: await jeService.getSystemAccountId(tenantId, '2200'), debit: 0, credit: amt });
      await jeService.createJournalEntry(tenantId, userId, { entryDate: expenseDate, description: `${text} (accrued)`, sourceType: 'expense', sourceId: exp.id, paidTo: payee, lines }, t);
    }
    await row.update({ accounts_status: 'approved', expense_id: exp.id, approved_by: userId, approved_at: new Date(), rejection_reason: null, [K.amountCol]: amt }, { transaction: t });
    await logEvent(tenantId, row.vehicle_id, 'cost', `${K.label} cost approved by Accounts: ${describe(kind, row)} (${amt})`, userId, t);
  });
  await notifyCreator(tenantId, row, 'fleet_cost_approved', 'Fleet cost approved', `${describe(kind, row)} was approved by Accounts.`);
  return { kind, id, status: 'approved', expenseId };
};

const reject = async (tenantId, userId, kind, id, reason) => {
  const why = String(reason || '').trim();
  if (!why) throw ApiError.badRequest('Give a reason for rejecting this cost');
  const { K, row } = await loadPending(tenantId, kind, id);
  await row.update({ accounts_status: 'rejected', rejection_reason: why.slice(0, 1000), approved_by: userId, approved_at: new Date() });
  await logEvent(tenantId, row.vehicle_id, 'cost', `${K.label} cost rejected by Accounts: ${describe(kind, row)} — ${why.slice(0, 200)}`, userId);
  await notifyCreator(tenantId, row, 'fleet_cost_rejected', 'Fleet cost rejected', `${describe(kind, row)} was rejected: ${why.slice(0, 200)}`);
  return { kind, id, status: 'rejected' };
};

const resubmit = async (tenantId, userId, kind, id) => {
  const { K, row } = await loadPending(tenantId, kind, id, ['rejected']);
  await row.update({ accounts_status: 'pending', rejection_reason: null, approved_by: null, approved_at: null });
  await logEvent(tenantId, row.vehicle_id, 'cost', `${K.label} cost sent to Accounts again: ${describe(kind, row)}`, userId);
  await notifyAccounts(tenantId, kind, row, row.vehicle, userId);
  return { kind, id, status: 'pending' };
};

/** A record that Accounts has approved is locked. A rejected one goes back to pending when it is corrected. */
const assertEditable = (row) => {
  if (row.accounts_status === 'approved') throw ApiError.conflict('Accounts has approved this cost, so it can no longer be changed.');
};

const afterEdit = async (tenantId, kind, row, userId) => {
  if (row.accounts_status === 'rejected') {
    await row.update({ accounts_status: 'pending', rejection_reason: null, approved_by: null, approved_at: null });
    const v = await db.Vehicle.findOne({ where: { id: row.vehicle_id }, attributes: vehicleBrief, raw: true });
    await notifyAccounts(tenantId, kind, row, v, userId);
  }
};

const unlink = (url) => { if (url) fs.promises.unlink(path.join(config.upload.path, url.replace(/^\/?uploads\//, ''))).catch(() => {}); };

/* ─────────────── Other costs (fines, Salik, parking, insurance, registration) ─────────────── */

const otherInclude = [
  { model: db.Vehicle, as: 'vehicle', attributes: vehicleBrief },
  { model: db.User, as: 'driver', attributes: userAttrs, required: false },
  { model: db.User, as: 'creator', attributes: ['id', 'first_name', 'last_name'], required: false },
];

const listOther = async (tenantId, f = {}) => {
  const where = { tenant_id: tenantId };
  if (f.vehicleId) where.vehicle_id = Number(f.vehicleId);
  if (f.category) where.category = f.category;
  if (f.status) where.accounts_status = f.status;
  const from = isoDate(f.from);
  const to = isoDate(f.to);
  if (from || to) where.cost_date = { ...(from ? { [Op.gte]: from } : {}), ...(to ? { [Op.lte]: to } : {}) };
  const { count, rows } = await db.VehicleOtherCost.findAndCountAll({ where, include: otherInclude, order: [['cost_date', 'DESC'], ['id', 'DESC']], offset: f.offset, limit: f.limit, distinct: true });
  return { costs: rows.map((r) => r.get({ plain: true })), total: count };
};

const otherFields = (b) => {
  const amount = round2(num(b.amount) ?? 0);
  const vat = round2(num(b.vatAmount) ?? 0);
  return {
    category: clean(b.category, 60), cost_date: isoDate(b.costDate), amount, vat_amount: Math.min(vat, amount),
    reference: clean(b.reference, 120), description: clean(b.description, 500), driver_id: b.driverId ? Number(b.driverId) : null,
  };
};

const createOther = async (tenantId, b, file, userId) => {
  const d = otherFields(b);
  const fail = (m) => { if (file) fs.promises.unlink(file.path).catch(() => {}); throw ApiError.badRequest(m); };
  if (!b.vehicleId) fail('Choose a vehicle');
  if (!d.category) fail('Choose the type of cost');
  if (!d.cost_date) fail('Enter the date');
  if (d.amount <= 0) fail('Enter the amount');
  const vehicle = await db.Vehicle.findOne({ where: { id: Number(b.vehicleId), tenant_id: tenantId }, attributes: vehicleBrief, raw: true });
  if (!vehicle) fail('Vehicle not found');
  const row = await db.VehicleOtherCost.create({ ...d, tenant_id: tenantId, vehicle_id: vehicle.id, file_url: file ? uploadUrl(config, file) : null, file_name: file ? String(file.originalname).slice(0, 255) : null, accounts_status: 'pending', created_by: userId });
  await logEvent(tenantId, vehicle.id, 'cost', `${d.category} added (${d.amount})`, userId);
  await notifyAccounts(tenantId, 'other', row, vehicle, userId);
  return row.get({ plain: true });
};

const updateOther = async (tenantId, id, b, file, userId) => {
  const row = await db.VehicleOtherCost.findOne({ where: { id, tenant_id: tenantId } });
  if (!row) { if (file) fs.promises.unlink(file.path).catch(() => {}); throw ApiError.notFound('Cost not found'); }
  try { assertEditable(row); } catch (e) { if (file) fs.promises.unlink(file.path).catch(() => {}); throw e; }
  const d = otherFields({ category: row.category, costDate: row.cost_date, amount: row.amount, vatAmount: row.vat_amount, reference: row.reference, description: row.description, driverId: row.driver_id, ...b });
  if (!d.category || !d.cost_date || d.amount <= 0) { if (file) fs.promises.unlink(file.path).catch(() => {}); throw ApiError.badRequest('Type, date and amount are required'); }
  const patch = { ...d };
  if (file) { unlink(row.file_url); patch.file_url = uploadUrl(config, file); patch.file_name = String(file.originalname).slice(0, 255); }
  await row.update(patch);
  await logEvent(tenantId, row.vehicle_id, 'cost', `${d.category} updated`, userId);
  await afterEdit(tenantId, 'other', row, userId);
  return row.get({ plain: true });
};

const removeOther = async (tenantId, id, userId) => {
  const row = await db.VehicleOtherCost.findOne({ where: { id, tenant_id: tenantId } });
  if (!row) throw ApiError.notFound('Cost not found');
  assertEditable(row);
  await row.destroy();
  unlink(row.file_url);
  await logEvent(tenantId, row.vehicle_id, 'cost', `${row.category} deleted`, userId);
  return { deleted: true };
};

module.exports = {
  KINDS, MONEY_KEYS, describe, queue, approve, reject, resubmit, assertEditable, afterEdit, notifyAccounts, unlink,
  listOther, createOther, updateOther, removeOther,
};
