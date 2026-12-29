/**
 * Purchase Order Service
 */
const db = require('../models');
const { cleanCurrency } = require('../utils/currency');
const ApiError = require('../utils/apiError');
const notificationService = require('./notification.service');
const { applyDateOnlyColumnFilter } = require('../utils/dateRangeWhere');
const { isManagerRole, canApproveDirectly } = require('../utils/leadApproval');
const { assertManagerCanChangeStatus } = require('../utils/statusChangeGuard');
const { Op } = db.Sequelize;
const jeService = require('./journalEntry.service');
const vendorBillService = require('./vendorBill.service');
const { nextReferenceNumber } = require('../utils/referenceNumber');
const { isVatApplicable } = require('../utils/lineVat');
/** A zero-value PO would create an empty accrual and a permanent AED 0.00 'unpaid' payable. */
function assertApprovableTotal(items) {
  const total = (items || []).reduce((sum, it) => {
    const line = parseFloat(it.total ?? it.line_total);
    return sum + (Number.isFinite(line) ? line : (parseFloat(it.quantity) || 0) * (parseFloat(it.price) || 0));
  }, 0);
  if (!(total > 0.005)) {
    throw ApiError.badRequest('Cannot approve a purchase order with a zero total — add priced items first');
  }
}
const PURCHASE_QUOTATION_SEED = 653; // old ERP's last purchase quotation was QT/PURC/653/2

const PO_STATUS = {
  NEW: 'new',
  SENT: 'sent',
  UNDER_REVIEW: 'under_review',
  REVISED: 'revised',
  PENDING_APPROVAL: 'pending_approval',
  APPROVED: 'approved',
  REJECTED: 'rejected',
};

const CLIENT_APPROVABLE_STATUSES = [
  PO_STATUS.NEW,
  PO_STATUS.SENT,
  PO_STATUS.UNDER_REVIEW,
  PO_STATUS.REVISED,
  PO_STATUS.PENDING_APPROVAL,
];
const CLIENT_EDITABLE_STATUSES = [
  PO_STATUS.NEW,
  PO_STATUS.SENT,
  PO_STATUS.UNDER_REVIEW,
  PO_STATUS.REVISED,
  PO_STATUS.REJECTED,
];

const _isClientQuotation = (po) => Boolean(po.company_id) && String(po.document_type).toLowerCase() === 'quotation';
const _isVendorQuotation = (po) => Boolean(po.supplier_id) && String(po.document_type).toLowerCase() === 'quotation';

const normalizePoItems = (items, existingItems = [], isBill = false) => {
  return items.map((it, i) => {
    const existing = existingItems[i];
    const price = isBill && existing ? String(existing.price ?? '') : String(it.price ?? '');
    const productServiceId = isBill && existing ? existing.product_service_id : it.productServiceId;
    const itemDescription = isBill && existing
      ? (existing.item_description || null)
      : (it.itemDescription || null);
    const qty = parseFloat(it.quantity) || 0;
    const priceNum = parseFloat(price) || 0;
    const total = (qty * priceNum).toFixed(2);
    const unitOfMeasure = isBill && existing
      ? (existing.unit_of_measure || null)
      : (it.unitOfMeasure != null && String(it.unitOfMeasure).trim() !== ''
        ? String(it.unitOfMeasure).trim()
        : null);
    // "No VAT" lines keep their flag; a bill keeps what its purchase order had.
    const vatApplicable = isBill && existing ? isVatApplicable(existing) : isVatApplicable(it);
    return {
      productServiceId,
      itemDescription,
      quantity: String(it.quantity ?? ''),
      price,
      total,
      unitOfMeasure,
      vatApplicable,
    };
  });
};

const getAll = async (tenantId, filters) => {
  const { offset, limit, search, supplierId, companyId, dealId, status, statusNot, side, dateFrom, dateTo, scopeUserId, hasWorkOrder } = filters;
  const where = { tenant_id: tenantId };
  const andConditions = [];
  if (hasWorkOrder === true) where['$sourceWorkOrder.id$'] = { [Op.ne]: null };
  if (hasWorkOrder === false) where['$sourceWorkOrder.id$'] = null;

  if (scopeUserId) {
    andConditions.push({
      [Op.or]: [
        { created_by: scopeUserId },
        {
          created_by: null,
          '$deal.assigned_to$': scopeUserId,
        },
      ],
    });
  }

  if (companyId) {
    where.company_id = companyId;
  } else if (side === 'client') {
    where.company_id = { [Op.not]: null };
  }
  if (supplierId) {
    where.supplier_id = supplierId;
  } else if (side === 'supplier') {
    where.supplier_id = { [Op.not]: null };
  }
  if (dealId) where.deal_id = dealId;
  if (status) {
    where.status = status;
  } else if (statusNot) {
    where.status = { [Op.ne]: statusNot };
  }
  applyDateOnlyColumnFilter(where, 'po_date', dateFrom, dateTo);

  if (search) {
    andConditions.push({
      [Op.or]: [
        { '$supplier.company_name$': { [Op.like]: `%${search}%` } },
        { '$company.company_name$': { [Op.like]: `%${search}%` } },
      ],
    });
  }

  if (andConditions.length === 1) {
    Object.assign(where, andConditions[0]);
  } else if (andConditions.length > 1) {
    where[Op.and] = andConditions;
  }

  const { count, rows } = await db.PurchaseOrder.findAndCountAll({
    where,
    include: [
      { model: db.Deal, as: 'deal', attributes: ['id', 'title', 'deal_number', 'assigned_to'], required: false },
      { model: db.Supplier, as: 'supplier', attributes: ['id', 'company_name'], required: false },
      { model: db.Company, as: 'company', attributes: ['id', 'company_name'], required: false },
      {
        model: db.PurchaseOrderItem,
        as: 'items',
        include: [{ model: db.ProductService, as: 'productService', attributes: ['id', 'name'], required: false }],
        required: false,
      },
      { model: db.TermsAndConditions, as: 'terms', through: { attributes: [] }, attributes: ['id', 'title'], required: false },
      {
        model: db.WorkOrder,
        as: 'sourceWorkOrder',
        attributes: ['id', 'title', 'status'],
        required: false,
        include: [
          {
            model: db.PurchaseOrder,
            as: 'purchaseBills',
            attributes: ['id', 'status', 'company_id', 'supplier_id', 'document_type', 'po_date'],
            required: false,
          },
        ],
      },
    ],
    offset,
    limit,
    order: [['created_at', 'DESC']],
    distinct: true,
    subQuery: false,
  });

  return { purchaseOrders: rows, total: count };
};

const _poAccessibleByScope = (po, scopeUserId) => {
  if (!scopeUserId) return true;
  if (po.created_by === scopeUserId) return true;
  const dealAssigned = po.deal?.assigned_to ?? po.get?.('deal.assigned_to');
  if (!po.created_by && dealAssigned === scopeUserId) return true;
  return false;
};

const getById = async (tenantId, poId, scope = {}) => {
  const po = await db.PurchaseOrder.findOne({
    where: { id: poId, tenant_id: tenantId },
    include: [
      { model: db.Deal, as: 'deal', attributes: ['id', 'title', 'deal_number', 'assigned_to', 'certificate_required', 'required_certificate_types', 'wds_required'] },
      { model: db.Company, as: 'company', required: false },
      { model: db.Supplier, as: 'supplier', required: false },
      {
        model: db.PurchaseOrderItem,
        as: 'items',
        include: [{ model: db.ProductService, as: 'productService' }],
        order: [['sort_order', 'ASC'], ['id', 'ASC']],
      },
      { model: db.TermsAndConditions, as: 'terms', through: { attributes: ['sort_order'] } },
      {
        model: db.WorkOrder,
        as: 'sourceWorkOrder',
        attributes: ['id', 'title', 'status'],
        required: false,
        include: [
          {
            model: db.PurchaseOrder,
            as: 'purchaseBills',
            attributes: ['id', 'status', 'company_id', 'supplier_id', 'document_type', 'po_date'],
            required: false,
          },
        ],
      },
    ],
  });
  if (!po) throw ApiError.notFound('Purchase order not found');
  // Preserve the arranged terms order for the form and the PDF.
  if (po.terms?.length) {
    po.terms.sort((a, b) => (a.PurchaseOrderTerm?.sort_order ?? 0) - (b.PurchaseOrderTerm?.sort_order ?? 0));
  }
  if (scope.scopeUserId && !_poAccessibleByScope(po, scope.scopeUserId)) {
    throw ApiError.notFound('Purchase order not found');
  }
  return po;
};

const _validateParty = async (tenantId, companyId, supplierId) => {
  const hasC = companyId != null && companyId !== '';
  const hasS = supplierId != null && supplierId !== '';
  if (hasC === hasS) {
    throw ApiError.badRequest('Specify exactly one of company (client) or supplier (vendor)');
  }
  if (hasC) {
    const company = await db.Company.findOne({ where: { id: companyId, tenant_id: tenantId } });
    if (!company) throw ApiError.badRequest('Company not found');
  }
  if (hasS) {
    const supplier = await db.Supplier.findOne({ where: { id: supplierId, tenant_id: tenantId } });
    if (!supplier) throw ApiError.badRequest('Supplier not found');
  }
  return { hasC, hasS };
};

/** Expense head debited when the PO is approved: an active, postable expense account (never a group). */
const _validateExpenseHead = async (tenantId, accountId) => {
  if (accountId == null || accountId === '') return null;
  const acc = await db.ChartOfAccounts.findOne({
    where: { id: accountId, tenant_id: tenantId, type: 'expense', is_group: false, is_active: true },
    attributes: ['id'],
  });
  if (!acc) throw ApiError.badRequest('Invalid expense account — choose an active expense account (not a group)');
  return acc.id;
};

const create = async (tenantId, data, scope = {}) => {
  const { currency, dealId, companyId, supplierId, poDate, expectedDelivery, items, termsAndConditionsIds, status, dueDate, workOrderId, documentType, expenseAccountId } = data;

  await _validateParty(tenantId, companyId, supplierId);
  const expenseHeadId = await _validateExpenseHead(tenantId, expenseAccountId);
  const hasC = companyId != null && companyId !== '';
  const hasS = supplierId != null && supplierId !== '';

  let dealCurrency = null;
  if (dealId) {
    const deal = await db.Deal.findOne({ where: { id: dealId, tenant_id: tenantId } });
    if (!deal) throw ApiError.badRequest('Deal not found');
    dealCurrency = deal.currency || null;
    if (scope.scopeUserId && deal.assigned_to !== scope.scopeUserId) {
      throw ApiError.forbidden('You can only create purchase quotations for your own deals');
    }
    // Client purchase quotations are versioned per deal; once one is approved it is final.
    if (hasC && !hasS && documentType !== 'bill') {
      const approvedClientQuotation = await db.PurchaseOrder.count({
        where: {
          tenant_id: tenantId,
          deal_id: dealId,
          status: PO_STATUS.APPROVED,
          company_id: { [db.Sequelize.Op.ne]: null },
          supplier_id: null,
          document_type: 'quotation',
        },
      });
      if (approvedClientQuotation > 0) {
        throw ApiError.badRequest('This deal already has an approved purchase quotation, so a new version cannot be created');
      }
    }
  }

  if (!items || !Array.isArray(items) || items.length === 0) {
    throw ApiError.badRequest('At least one item is required');
  }

  const isBill = documentType === 'bill';
  let resolvedStatus;
  if (isBill || hasS) {
    resolvedStatus = PO_STATUS.APPROVED;
    assertApprovableTotal(items);
  } else {
    resolvedStatus = PO_STATUS.NEW;
  }
  const normalizedItems = normalizePoItems(items, [], isBill);

  if (isBill && workOrderId) {
    const dupWhere = {
      tenant_id: tenantId,
      work_order_id: workOrderId,
      document_type: 'bill',
    };
    if (hasC) dupWhere.company_id = companyId;
    if (hasS) dupWhere.supplier_id = supplierId;
    const existingBill = await db.PurchaseOrder.findOne({ where: dupWhere, attributes: ['id'] });
    if (existingBill) {
      throw ApiError.badRequest('A purchase bill already exists for this work order and party');
    }
  }

  const po = await db.sequelize.transaction(async (t) => {
    const referenceNumber = await nextReferenceNumber(db.PurchaseOrder, PURCHASE_QUOTATION_SEED, t);
    const newPo = await db.PurchaseOrder.create(
      {
        tenant_id: tenantId,
        deal_id: dealId || null,
        company_id: hasC ? companyId : null,
        supplier_id: hasS ? supplierId : null,
        po_date: poDate,
        currency: cleanCurrency(currency, dealCurrency),
        expected_delivery: expectedDelivery || null,
        status: resolvedStatus,
        due_date: dueDate != null && dueDate !== '' ? dueDate : null,
        expense_account_id: expenseHeadId,
        work_order_id: workOrderId || null,
        document_type: documentType === 'bill' ? 'bill' : 'quotation',
        created_by: scope.scopeUserId || null,
        reference_number: referenceNumber,
      },
      { transaction: t }
    );

    for (let i = 0; i < normalizedItems.length; i++) {
      const it = normalizedItems[i];
      await db.PurchaseOrderItem.create(
        {
          purchase_order_id: newPo.id,
          product_service_id: it.productServiceId,
          item_description: it.itemDescription || null,
          quantity: String(it.quantity ?? ''),
          price: String(it.price ?? ''),
          total: String(it.total ?? ''),
          unit_of_measure: it.unitOfMeasure || null,
          vat_applicable: it.vatApplicable !== false,
          sort_order: i,
        },
        { transaction: t }
      );
    }

    if (termsAndConditionsIds && Array.isArray(termsAndConditionsIds) && termsAndConditionsIds.length > 0) {
      for (let i = 0; i < termsAndConditionsIds.length; i++) {
        await db.PurchaseOrderTerm.create(
          {
            purchase_order_id: newPo.id,
            terms_and_conditions_id: termsAndConditionsIds[i],
            sort_order: i,
          },
          { transaction: t }
        );
      }
    }

    // Approval posts nothing: it needs the expense head / sub-head and sends the PO to "Awaiting bill".
    if (resolvedStatus === 'approved') {
      await vendorBillService.approvePoForBilling(tenantId, newPo.id, t);
    }

    return newPo;
  });

  return getById(tenantId, po.id);
};

const update = async (tenantId, poId, data, actor = null, scope = {}) => {
  const po = await getById(tenantId, poId, scope);
  const { currency, dealId, companyId, supplierId, poDate, expectedDelivery, items, termsAndConditionsIds, status, dueDate, expenseAccountId } = data;
  const nextExpenseHeadId = expenseAccountId !== undefined
    ? await _validateExpenseHead(tenantId, expenseAccountId)
    : po.expense_account_id;

  let nextCompanyId = po.company_id;
  let nextSupplierId = po.supplier_id;
  if (companyId !== undefined || supplierId !== undefined) {
    nextCompanyId = companyId !== undefined ? (companyId || null) : po.company_id;
    nextSupplierId = supplierId !== undefined ? (supplierId || null) : po.supplier_id;
    if (nextSupplierId) nextCompanyId = null;
    else if (nextCompanyId) nextSupplierId = null;
    await _validateParty(tenantId, nextCompanyId, nextSupplierId);
  }

  if (dealId !== undefined) {
    if (dealId) {
      const deal = await db.Deal.findOne({ where: { id: dealId, tenant_id: tenantId } });
      if (!deal) throw ApiError.badRequest('Deal not found');
    }
  }

  const prevStatus = po.status;
  let nextStatus = po.status;

  if (_isVendorQuotation(po)) {
    if (status !== undefined && status !== PO_STATUS.APPROVED) {
      throw ApiError.badRequest('Vendor purchase quotations are auto-approved and cannot change status');
    }
    nextStatus = PO_STATUS.APPROVED;
  } else if (_isClientQuotation(po)) {
    if (po.status === PO_STATUS.APPROVED) {
      throw ApiError.badRequest('Approved purchase quotations cannot be edited');
    }
    if (status !== undefined) {
      assertManagerCanChangeStatus(actor, po.status, status);
      if (po.status === PO_STATUS.PENDING_APPROVAL && status !== PO_STATUS.REJECTED) {
        throw ApiError.badRequest('Purchase quotation is awaiting approval');
      }
      if (status === PO_STATUS.APPROVED || status === PO_STATUS.PENDING_APPROVAL) {
        throw ApiError.badRequest('Purchase quotation approval is required. Use the approval workflow.');
      }
      if (!CLIENT_EDITABLE_STATUSES.includes(status)) {
        throw ApiError.badRequest('Purchase quotation status cannot be set directly. Use the approval workflow.');
      }
      nextStatus = status;
    }
  } else if (status !== undefined) {
    assertManagerCanChangeStatus(actor, po.status, status);
    nextStatus = status;
  }

  await db.sequelize.transaction(async (t) => {
    await po.update(
      {
        deal_id: dealId !== undefined ? (dealId || null) : po.deal_id,
        company_id: nextCompanyId,
        supplier_id: nextSupplierId,
        po_date: poDate ?? po.po_date,
        currency: currency !== undefined ? cleanCurrency(currency, po.currency) : po.currency,
        expected_delivery: expectedDelivery !== undefined ? expectedDelivery : po.expected_delivery,
        status: nextStatus,
        due_date: dueDate !== undefined ? (dueDate || null) : po.due_date,
        expense_account_id: nextExpenseHeadId || null,
      },
      { transaction: t }
    );

    if (items && Array.isArray(items)) {
      const isBill = String(po.document_type).toLowerCase() === 'bill';
      const normalizedItems = normalizePoItems(items, po.items || [], isBill);
      await db.PurchaseOrderItem.destroy({ where: { purchase_order_id: po.id }, transaction: t });
      for (let i = 0; i < normalizedItems.length; i++) {
        const it = normalizedItems[i];
        await db.PurchaseOrderItem.create(
          {
            purchase_order_id: po.id,
            product_service_id: it.productServiceId,
            item_description: it.itemDescription || null,
            quantity: String(it.quantity ?? ''),
            price: String(it.price ?? ''),
            total: String(it.total ?? ''),
            unit_of_measure: it.unitOfMeasure || null,
            vat_applicable: it.vatApplicable !== false,
            sort_order: i,
          },
          { transaction: t }
        );
      }
    }

    if (termsAndConditionsIds !== undefined) {
      await db.PurchaseOrderTerm.destroy({ where: { purchase_order_id: po.id }, transaction: t });
      if (Array.isArray(termsAndConditionsIds) && termsAndConditionsIds.length > 0) {
        for (let i = 0; i < termsAndConditionsIds.length; i++) {
          await db.PurchaseOrderTerm.create(
            {
              purchase_order_id: po.id,
              terms_and_conditions_id: termsAndConditionsIds[i],
              sort_order: i,
            },
            { transaction: t }
          );
        }
      }
    }

    // GL: Dr expense head / Cr Accrued Expenses (2200) — only when status transitions to 'approved'
    const becomingApproved = prevStatus !== PO_STATUS.APPROVED && nextStatus === PO_STATUS.APPROVED;
    if (becomingApproved) {
      assertApprovableTotal(items && Array.isArray(items) ? items : po.items || []);
    }

    if (becomingApproved) {
      await vendorBillService.approvePoForBilling(tenantId, po.id, t);
    }
  });

  return getById(tenantId, po.id);
};

const remove = async (tenantId, poId, scope = {}) => {
  const po = await getById(tenantId, poId, scope);
  await po.destroy();
};

const _dealItemsToBillLines = (dealItems) => dealItems.map((it) => ({
  productServiceId: it.product_service_id,
  itemDescription: it.notes || null,
  quantity: String(it.quantity ?? ''),
  price: String(it.unit_price ?? ''),
  total: String(it.line_total ?? ''),
  vatApplicable: isVatApplicable(it),
}));

const _ensurePurchaseBillForWorkOrderParty = async (tenantId, workOrderId, party) => {
  const isClient = party === 'client';
  const existingWhere = {
    tenant_id: tenantId,
    work_order_id: workOrderId,
    document_type: 'bill',
  };
  if (isClient) {
    existingWhere.company_id = { [Op.ne]: null };
  } else {
    existingWhere.supplier_id = { [Op.ne]: null };
  }
  const existing = await db.PurchaseOrder.findOne({ where: existingWhere });
  if (existing) return existing;

  const wo = await db.WorkOrder.findOne({
    where: { id: workOrderId, tenant_id: tenantId },
    include: [{
      model: db.Deal,
      as: 'deal',
      include: [{ model: db.DealItem, as: 'items' }],
    }],
  });
  if (!wo?.deal || wo.deal.deal_type !== 'offer_to_purchase') return null;

  const dealItems = wo.deal.items || [];
  if (dealItems.length === 0) return null;

  const items = _dealItemsToBillLines(dealItems);
  const base = {
    dealId: wo.deal_id,
    poDate: new Date().toISOString().slice(0, 10),
    items,
    status: 'approved',
    documentType: 'bill',
    workOrderId,
  };

  if (isClient) {
    const companyId = wo.deal.company_id;
    if (!companyId) return null;
    return create(tenantId, { ...base, companyId, supplierId: null }, { scopeUserId: wo.deal.assigned_to });
  }

  const supplierId = wo.deal.downstream_partner_supplier_id || wo.deal.supplier_id;
  if (!supplierId) return null;
  return create(tenantId, { ...base, supplierId, companyId: null }, { scopeUserId: wo.deal.assigned_to });
};

const ensurePurchaseBillForWorkOrder = async (tenantId, workOrderId) => {
  const clientBill = await _ensurePurchaseBillForWorkOrderParty(tenantId, workOrderId, 'client');
  const vendorBill = await _ensurePurchaseBillForWorkOrderParty(tenantId, workOrderId, 'vendor');
  return vendorBill || clientBill || null;
};

const _approveClientQuotation = async (po, { approvedByUserId, requestedPickupDate }) => {
  if (!_isClientQuotation(po)) {
    throw ApiError.badRequest('Only client purchase quotations use the approval workflow');
  }
  if (po.status === PO_STATUS.APPROVED) {
    throw ApiError.badRequest('Purchase quotation is already approved');
  }
  if (po.status === PO_STATUS.REJECTED) {
    throw ApiError.badRequest('Rejected purchase quotations cannot be approved');
  }
  if (!CLIENT_APPROVABLE_STATUSES.includes(po.status)) {
    throw ApiError.badRequest('Purchase quotation cannot be approved in its current status');
  }

  const pickupDate = requestedPickupDate || po.requested_pickup_date || null;

  await po.update({
    status: PO_STATUS.APPROVED,
    approved_by: approvedByUserId || null,
    approved_at: new Date(),
    approval_requested_at: null,
    requested_pickup_date: pickupDate,
    pickup_date_status: pickupDate ? 'pending' : null,
    confirmed_pickup_date: null,
    pickup_reschedule_note: null,
  });
};

/** Operations confirms the sales-requested pickup date. */
const confirmPickupDate = async (tenantId, poId, actor = {}) => {
  const po = await db.PurchaseOrder.findOne({ where: { id: poId, tenant_id: tenantId } });
  if (!po) throw ApiError.notFound('Purchase order not found');
  if (po.status !== PO_STATUS.APPROVED) {
    throw ApiError.badRequest('Only approved purchase orders have a pickup date to confirm');
  }
  if (!po.requested_pickup_date) {
    throw ApiError.badRequest('No pickup date has been requested for this purchase order');
  }

  await po.update({
    pickup_date_status: 'confirmed',
    confirmed_pickup_date: po.requested_pickup_date,
    pickup_reschedule_note: null,
  });

  const confirmedByUser = actor.userId ? await db.User.findByPk(actor.userId, { attributes: ['first_name', 'last_name'] }) : null;
  await notificationService.notifyPickupDateConfirmed(tenantId, 'purchase_order', po, po.created_by, confirmedByUser);

  return getById(tenantId, poId);
};

/** Operations requests a different pickup date instead of confirming. */
const requestPickupReschedule = async (tenantId, poId, actor = {}, note = null) => {
  const po = await db.PurchaseOrder.findOne({ where: { id: poId, tenant_id: tenantId } });
  if (!po) throw ApiError.notFound('Purchase order not found');
  if (po.status !== PO_STATUS.APPROVED) {
    throw ApiError.badRequest('Only approved purchase orders have a pickup date to reschedule');
  }
  if (!po.requested_pickup_date) {
    throw ApiError.badRequest('No pickup date has been requested for this purchase order');
  }

  await po.update({
    pickup_date_status: 'reschedule_requested',
    pickup_reschedule_note: note || null,
  });

  const requestedByUser = actor.userId ? await db.User.findByPk(actor.userId, { attributes: ['first_name', 'last_name'] }) : null;
  await notificationService.notifyPickupRescheduleRequested(tenantId, 'purchase_order', po, po.created_by, requestedByUser, note);

  return getById(tenantId, poId);
};

/** Sales submits a new pickup date after operations requested a reschedule. */
const reschedulePickupDate = async (tenantId, poId, scope = {}, actor = {}, newPickupDate) => {
  if (!newPickupDate) throw ApiError.badRequest('New pickup date is required');
  const po = await getById(tenantId, poId, scope);
  if (po.pickup_date_status !== 'reschedule_requested') {
    throw ApiError.badRequest('Operations has not requested a reschedule for this purchase order');
  }

  await po.update({
    requested_pickup_date: newPickupDate,
    pickup_date_status: 'pending',
    pickup_reschedule_note: null,
  });

  const rescheduledByUser = actor.userId ? await db.User.findByPk(actor.userId, { attributes: ['first_name', 'last_name'] }) : null;
  await notificationService.notifyPickupDateRescheduled(tenantId, 'purchase_order', po, rescheduledByUser);

  return getById(tenantId, poId);
};

const approve = async (tenantId, poId, actor = {}, scope = {}, requestedPickupDate = null) => {
  if (!canApproveDirectly(actor, 'purchase_orders.approve')) {
    throw ApiError.forbidden('Only a manager can approve purchase quotations. Request manager approval instead.');
  }

  const po = await getById(tenantId, poId, scope);

  const prevStatus = po.status;
  assertApprovableTotal(po.items || []);
  // No expense head is needed to approve: nothing is posted, and accounts choose the head on the bill.
  await _approveClientQuotation(po, { approvedByUserId: actor.userId, requestedPickupDate });

  const approvedByUser = actor.userId ? await db.User.findByPk(actor.userId, { attributes: ['first_name', 'last_name'] }) : null;
  await notificationService.notifyPurchaseOrderApproved(tenantId, po, approvedByUser);
  if (po.requested_pickup_date) {
    await notificationService.notifyPickupDateScheduled(tenantId, 'purchase_order', po, approvedByUser);
  }

  if (prevStatus !== PO_STATUS.APPROVED) {
    await vendorBillService.approvePoForBilling(tenantId, poId);
  }

  return getById(tenantId, poId);
};

const requestApproval = async (tenantId, poId, requestedByUser = null, scope = {}, requestedPickupDate = null) => {
  const po = await getById(tenantId, poId, scope);
  if (!_isClientQuotation(po)) {
    throw ApiError.badRequest('Only client purchase quotations can be submitted for approval');
  }
  if (po.status === PO_STATUS.APPROVED) {
    throw ApiError.badRequest('Purchase quotation is already approved');
  }
  if (po.status === PO_STATUS.REJECTED) {
    throw ApiError.badRequest('Rejected purchase quotations cannot be submitted for approval');
  }
  if (po.status === PO_STATUS.PENDING_APPROVAL) {
    throw ApiError.badRequest('Approval has already been requested');
  }
  if (![PO_STATUS.NEW, PO_STATUS.SENT, PO_STATUS.UNDER_REVIEW, PO_STATUS.REVISED].includes(po.status)) {
    throw ApiError.badRequest('Purchase quotation cannot be submitted for approval in its current status');
  }

  await po.update({
    status: PO_STATUS.PENDING_APPROVAL,
    approval_requested_at: new Date(),
    requested_pickup_date: requestedPickupDate || null,
  });

  await notificationService.notifyPurchaseOrderApprovalRequested(tenantId, po, requestedByUser);

  return getById(tenantId, poId);
};

const setPickupRequestNote = async (tenantId, poId, note) => {
  if (note === undefined) return;
  await db.PurchaseOrder.update({ pickup_request_note: note ? String(note).trim() : null }, { where: { id: poId, tenant_id: tenantId } });
};

module.exports = {
  setPickupRequestNote,
  getAll,
  getById,
  create,
  update,
  remove,
  ensurePurchaseBillForWorkOrder,
  approve,
  requestApproval,
  confirmPickupDate,
  requestPickupReschedule,
  reschedulePickupDate,
};
