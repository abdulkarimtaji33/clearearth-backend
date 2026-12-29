/**
 * Quotation Service
 */
const db = require('../models');
const ApiError = require('../utils/apiError');
const notificationService = require('./notification.service');
const { nextReferenceNumber } = require('../utils/referenceNumber');
const SERVICE_QUOTATION_SEED = 654; // old ERP's last service quotation was QT/SERV/654/1
const { applyDateOnlyColumnFilter } = require('../utils/dateRangeWhere');
const { isManagerRole, canApproveDirectly } = require('../utils/leadApproval');
const { baseCurrency, cleanCurrency } = require('../utils/currency');
const { Op } = db.Sequelize;

const QUOTATION_STATUS = {
  NEW: 'new',
  SENT: 'sent',
  UNDER_REVIEW: 'under_review',
  REVISED: 'revised',
  PENDING_APPROVAL: 'pending_approval',
  APPROVED: 'approved',
  REJECTED: 'rejected',
};

const APPROVABLE_STATUSES = [
  QUOTATION_STATUS.NEW,
  QUOTATION_STATUS.SENT,
  QUOTATION_STATUS.UNDER_REVIEW,
  QUOTATION_STATUS.REVISED,
  QUOTATION_STATUS.PENDING_APPROVAL,
];
const getAll = async (tenantId, filters) => {
  const { offset, limit, search, status, statusNot, dealId, scopeUserId, dateFrom, dateTo, hasWorkOrder } = filters;
  const where = { tenant_id: tenantId };

  if (scopeUserId) where.prepared_by = scopeUserId;
  if (status) {
    where.status = status;
  } else if (statusNot) {
    where.status = { [Op.ne]: statusNot };
  }
  if (dealId) where.deal_id = dealId;
  if (hasWorkOrder === true) where['$workOrder.id$'] = { [Op.ne]: null };
  if (hasWorkOrder === false) where['$workOrder.id$'] = null;

  const dealWhereForSearch = () => {
    if (!search) return undefined;
    const s = String(search).trim();
    const or = [
      { title: { [Op.like]: `%${s}%` } },
      { deal_number: { [Op.like]: `%${s}%` } },
    ];
    const n = parseInt(s, 10);
    if (String(n) === s && n > 0) or.push({ id: n });
    return { [Op.or]: or };
  };
  const dealInclude = {
    model: db.Deal,
    as: 'deal',
    attributes: ['id', 'title', 'deal_number'],
    required: !search,
    where: dealWhereForSearch(),
    include: [
      {
        model: db.DealItem,
        as: 'items',
        attributes: ['id', 'line_total'],
        required: false,
      },
    ],
  };
  if (search) dealInclude.required = true;
  applyDateOnlyColumnFilter(where, 'quotation_date', dateFrom, dateTo);

  const { count, rows } = await db.Quotation.findAndCountAll({
    where,
    include: [
      dealInclude,
      { model: db.User, as: 'preparedByUser', attributes: ['id', 'first_name', 'last_name'], required: false },
      { model: db.WorkOrder, as: 'workOrder', attributes: ['id', 'title', 'status'], required: false },
    ],
    offset,
    limit,
    order: [['created_at', 'DESC']],
    distinct: true,
    subQuery: false,
  });

  return { quotations: rows.map(withLineTotal), total: count };
};

/** The quotation total comes from its lines when it has any (the stored header amount can be stale/0). */
const withLineTotal = (quotation) => {
  const items = (quotation && quotation.deal && quotation.deal.items) || [];
  if (items.length) {
    const sum = Math.round(items.reduce((s, it) => s + (parseFloat(it.line_total) || 0), 0) * 100) / 100;
    if (sum > 0) quotation.setDataValue('quotation_amount', sum.toFixed(2));
  }
  return quotation;
};

const getById = async (tenantId, quotationId, scope = {}) => {
  const where = { id: quotationId, tenant_id: tenantId };
  if (scope.scopeUserId) where.prepared_by = scope.scopeUserId;
  const quotation = await db.Quotation.findOne({
    where,
    include: [
      {
        model: db.Deal,
        as: 'deal',
        include: [
          {
            model: db.DealItem,
            as: 'items',
            include: [{ model: db.ProductService, as: 'productService', attributes: ['id', 'name', 'unit_of_measure'] }],
          },
        ],
      },
      { model: db.User, as: 'preparedByUser', attributes: ['id', 'first_name', 'last_name', 'email'] },
      { model: db.WorkOrder, as: 'workOrder', attributes: ['id', 'title', 'status'], required: false },
      { model: db.ProformaInvoice, as: 'proformaInvoice', attributes: ['id', 'proforma_number'], required: false },
    ],
  });
  if (!quotation) throw ApiError.notFound('Quotation not found');
  return withLineTotal(quotation);
};

const create = async (tenantId, data, scope = {}) => {
  const { dealId, preparedBy, quotationDate, quotationAmount, remarks } = data;
  const requestedCurrency = cleanCurrency(data.currency, baseCurrency());

  const dealWhere = { id: dealId, tenant_id: tenantId };
  if (scope.scopeUserId) dealWhere.assigned_to = scope.scopeUserId;
  const deal = await db.Deal.findOne({ where: dealWhere });
  if (!deal) throw ApiError.badRequest('Deal not found');
  // A quotation always uses the currency of its deal (the lines are priced in it).
  const currency = cleanCurrency(deal.currency, requestedCurrency);
  const quotableStatuses = ['approved', 'quotation_sent', 'negotiation', 'won'];
  if (!quotableStatuses.includes(deal.status)) {
    throw ApiError.badRequest('Deal must be approved before creating a quotation');
  }

  const effectivePreparedBy = scope.scopeUserId || preparedBy;
  const user = await db.User.findOne({ where: { id: effectivePreparedBy, tenant_id: tenantId } });
  if (!user) throw ApiError.badRequest('User not found');

  const approvedCount = await db.Quotation.count({
    where: { tenant_id: tenantId, deal_id: dealId, status: QUOTATION_STATUS.APPROVED },
  });
  if (approvedCount > 0) {
    throw ApiError.badRequest('This deal already has an approved quotation, so a new version cannot be created');
  }

  const quotation = await db.sequelize.transaction(async (t) => {
    // Quotations of one deal are saved one at a time: a second request (a double click, a retry) waits here for the first.
    await db.Deal.findOne({ where: { id: dealId, tenant_id: tenantId }, attributes: ['id'], transaction: t, lock: t.LOCK.UPDATE });

    // When the very same quotation was saved a moment ago, hand that one back instead of creating another version.
    const justNow = await db.Quotation.findOne({
      where: {
        tenant_id: tenantId,
        deal_id: dealId,
        prepared_by: effectivePreparedBy,
        status: QUOTATION_STATUS.NEW,
        quotation_amount: parseFloat(quotationAmount) || 0,
        currency,
        remarks: remarks || null,
        created_at: { [Op.gte]: new Date(Date.now() - 60 * 1000) },
      },
      order: [['id', 'DESC']],
      transaction: t,
    });
    if (justNow) return justNow;

    const existingCount = await db.Quotation.count({ where: { tenant_id: tenantId, deal_id: dealId }, transaction: t });
    let referenceNumber;
    if (existingCount > 0) {
      const firstQuotation = await db.Quotation.findOne({
        where: { tenant_id: tenantId, deal_id: dealId },
        order: [['id', 'ASC']],
        transaction: t,
      });
      referenceNumber = firstQuotation?.reference_number
        ?? (await nextReferenceNumber(db.Quotation, SERVICE_QUOTATION_SEED, t));
    } else {
      referenceNumber = await nextReferenceNumber(db.Quotation, SERVICE_QUOTATION_SEED, t);
    }
    return db.Quotation.create(
      {
        tenant_id: tenantId,
        deal_id: dealId,
        prepared_by: effectivePreparedBy,
        quotation_date: quotationDate,
        expiry_date: /^\d{4}-\d{2}-\d{2}$/.test(String(data.expiryDate || '')) ? data.expiryDate : null,
        quotation_amount: parseFloat(quotationAmount) || 0,
        currency,
        status: QUOTATION_STATUS.NEW,
        version: existingCount + 1,
        reference_number: referenceNumber,
        remarks: remarks || null,
      },
      { transaction: t }
    );
  });

  return getById(tenantId, quotation.id);
};

const update = async (tenantId, quotationId, data, scope = {}, actor = null) => {
  throw ApiError.badRequest('Quotations cannot be edited after creation');
};

const _approveQuotation = async (quotation, { approvedByUserId, requestedPickupDate }, transaction = null) => {
  if (quotation.status === QUOTATION_STATUS.APPROVED) {
    throw ApiError.badRequest('Quotation is already approved');
  }
  if (quotation.status === QUOTATION_STATUS.REJECTED) {
    throw ApiError.badRequest('Rejected quotations cannot be approved');
  }
  if (!APPROVABLE_STATUSES.includes(quotation.status)) {
    throw ApiError.badRequest('Quotation cannot be approved in its current status');
  }

  const pickupDate = requestedPickupDate || quotation.requested_pickup_date || null;

  await quotation.update({
    status: QUOTATION_STATUS.APPROVED,
    approved_by: approvedByUserId || null,
    approved_at: new Date(),
    approval_requested_at: null,
    requested_pickup_date: pickupDate,
    pickup_date_status: pickupDate ? 'pending' : null,
    confirmed_pickup_date: null,
    pickup_reschedule_note: null,
  }, { transaction });
};

const approve = async (tenantId, quotationId, scope = {}, actor = {}, requestedPickupDate = null) => {
  if (!canApproveDirectly(actor, 'quotations.approve')) {
    throw ApiError.forbidden('Only a manager can approve quotations. Request manager approval instead.');
  }

  const where = { id: quotationId, tenant_id: tenantId };
  if (scope.scopeUserId) where.prepared_by = scope.scopeUserId;
  const quotation = await db.Quotation.findOne({
    where,
    include: [{ model: db.Deal, as: 'deal', attributes: ['id', 'title', 'deal_number'], required: false }],
  });
  if (!quotation) throw ApiError.notFound('Quotation not found');

  await db.sequelize.transaction(async (t) => {
    await _approveQuotation(quotation, { approvedByUserId: actor.userId, requestedPickupDate }, t);

    // Sales commission — opt-in per user, resilient to GL failures (see commission.service.js)
    try {
      const commissionService = require('./commission.service');
      await commissionService.createFromQuotation(tenantId, quotation, t);
    } catch (commErr) {
      console.warn('[Commission] creation skipped on quotation approval:', commErr.message);
    }
  });

  const approvedByUser = actor.userId ? await db.User.findByPk(actor.userId, { attributes: ['first_name', 'last_name'] }) : null;
  await notificationService.notifyQuotationApproved(tenantId, quotation, approvedByUser);
  if (quotation.requested_pickup_date) {
    await notificationService.notifyPickupDateScheduled(tenantId, 'quotation', quotation, approvedByUser);
  }

  return await getById(tenantId, quotationId);
};

/** Operations confirms the sales-requested pickup date. */
const confirmPickupDate = async (tenantId, quotationId, actor = {}) => {
  const quotation = await db.Quotation.findOne({ where: { id: quotationId, tenant_id: tenantId } });
  if (!quotation) throw ApiError.notFound('Quotation not found');
  if (quotation.status !== QUOTATION_STATUS.APPROVED) {
    throw ApiError.badRequest('Only approved quotations have a pickup date to confirm');
  }
  if (!quotation.requested_pickup_date) {
    throw ApiError.badRequest('No pickup date has been requested for this quotation');
  }

  await quotation.update({
    pickup_date_status: 'confirmed',
    confirmed_pickup_date: quotation.requested_pickup_date,
    pickup_reschedule_note: null,
  });

  const confirmedByUser = actor.userId ? await db.User.findByPk(actor.userId, { attributes: ['first_name', 'last_name'] }) : null;
  await notificationService.notifyPickupDateConfirmed(tenantId, 'quotation', quotation, quotation.prepared_by, confirmedByUser);

  return await getById(tenantId, quotationId);
};

/** Operations requests a different pickup date instead of confirming. */
const requestPickupReschedule = async (tenantId, quotationId, actor = {}, note = null) => {
  const quotation = await db.Quotation.findOne({ where: { id: quotationId, tenant_id: tenantId } });
  if (!quotation) throw ApiError.notFound('Quotation not found');
  if (quotation.status !== QUOTATION_STATUS.APPROVED) {
    throw ApiError.badRequest('Only approved quotations have a pickup date to reschedule');
  }
  if (!quotation.requested_pickup_date) {
    throw ApiError.badRequest('No pickup date has been requested for this quotation');
  }

  await quotation.update({
    pickup_date_status: 'reschedule_requested',
    pickup_reschedule_note: note || null,
  });

  const requestedByUser = actor.userId ? await db.User.findByPk(actor.userId, { attributes: ['first_name', 'last_name'] }) : null;
  await notificationService.notifyPickupRescheduleRequested(tenantId, 'quotation', quotation, quotation.prepared_by, requestedByUser, note);

  return await getById(tenantId, quotationId);
};

/** Sales submits a new pickup date after operations requested a reschedule. */
const reschedulePickupDate = async (tenantId, quotationId, scope = {}, actor = {}, newPickupDate) => {
  if (!newPickupDate) throw ApiError.badRequest('New pickup date is required');
  const where = { id: quotationId, tenant_id: tenantId };
  if (scope.scopeUserId) where.prepared_by = scope.scopeUserId;
  const quotation = await db.Quotation.findOne({ where });
  if (!quotation) throw ApiError.notFound('Quotation not found');
  if (quotation.pickup_date_status !== 'reschedule_requested') {
    throw ApiError.badRequest('Operations has not requested a reschedule for this quotation');
  }

  await quotation.update({
    requested_pickup_date: newPickupDate,
    pickup_date_status: 'pending',
    pickup_reschedule_note: null,
  });

  const rescheduledByUser = actor.userId ? await db.User.findByPk(actor.userId, { attributes: ['first_name', 'last_name'] }) : null;
  await notificationService.notifyPickupDateRescheduled(tenantId, 'quotation', quotation, rescheduledByUser);

  return await getById(tenantId, quotationId);
};

const requestApproval = async (tenantId, quotationId, scope = {}, requestedByUser = null, requestedPickupDate = null) => {
  const where = { id: quotationId, tenant_id: tenantId };
  if (scope.scopeUserId) where.prepared_by = scope.scopeUserId;
  const quotation = await db.Quotation.findOne({
    where,
    include: [
      { model: db.Deal, as: 'deal', attributes: ['id', 'title', 'deal_number'], required: false },
    ],
  });
  if (!quotation) throw ApiError.notFound('Quotation not found');

  if (quotation.status === QUOTATION_STATUS.APPROVED) {
    throw ApiError.badRequest('Quotation is already approved');
  }
  if (quotation.status === QUOTATION_STATUS.REJECTED) {
    throw ApiError.badRequest('Rejected quotations cannot be submitted for approval');
  }
  if (quotation.status === QUOTATION_STATUS.PENDING_APPROVAL) {
    throw ApiError.badRequest('Approval has already been requested');
  }
  if (![QUOTATION_STATUS.NEW, QUOTATION_STATUS.SENT, QUOTATION_STATUS.UNDER_REVIEW, QUOTATION_STATUS.REVISED].includes(quotation.status)) {
    throw ApiError.badRequest('Quotation cannot be submitted for approval in its current status');
  }

  await quotation.update({
    status: QUOTATION_STATUS.PENDING_APPROVAL,
    approval_requested_at: new Date(),
    requested_pickup_date: requestedPickupDate || null,
  });

  await notificationService.notifyQuotationApprovalRequested(tenantId, quotation, requestedByUser);

  return await getById(tenantId, quotationId);
};

const remove = async (tenantId, quotationId, scope = {}) => {
  const quotation = await getById(tenantId, quotationId, scope);
  await quotation.destroy();
};

const setPickupRequestNote = async (tenantId, quotationId, note) => {
  if (note === undefined) return;
  await db.Quotation.update({ pickup_request_note: note ? String(note).trim() : null }, { where: { id: quotationId, tenant_id: tenantId } });
};

module.exports = {
  setPickupRequestNote,
  getAll,
  getById,
  create,
  update,
  remove,
  approve,
  requestApproval,
  confirmPickupDate,
  requestPickupReschedule,
  reschedulePickupDate,
};

