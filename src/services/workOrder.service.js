/**
 * Work Order Service
 */
const db = require('../models');
const { applyDateOnlyColumnFilter, applyCreatedAtFilter } = require('../utils/dateRangeWhere');
const ApiError = require('../utils/apiError');
const { Op } = db.Sequelize;
const purchaseOrderService = require('./purchaseOrder.service');
const grnService = require('./grn.service');
const notificationService = require('./notification.service');

const taskInclude = {
  model: db.WorkOrderTask,
  as: 'tasks',
  separate: true,
  order: [['sort_order', 'ASC'], ['id', 'ASC']],
  include: [
    { model: db.User, as: 'assignedUser', attributes: ['id', 'first_name', 'last_name', 'email'], required: false },
    {
      model: db.User,
      as: 'assignees',
      attributes: ['id', 'first_name', 'last_name', 'email'],
      required: false,
      through: { attributes: [] },
    },
    { model: db.WorkOrderTaskAssignee, as: 'assigneeRows', attributes: ['user_id', 'role'], required: false },
    {
      model: db.WorkOrderTaskFile,
      as: 'files',
      required: false,
      separate: true,
      order: [['id', 'DESC']],
    },
    { model: db.WorkType, as: 'workType', attributes: ['id', 'name'], required: false },
    {
      model: db.WorkOrderTaskExpense,
      as: 'expenses',
      required: false,
      separate: true,
      order: [['sort_order', 'ASC'], ['id', 'ASC']],
      include: [
        { model: db.Expense, as: 'ledgerExpense', required: false, attributes: ['id', 'category', 'amount', 'expense_date', 'reference'] },
      ],
    },
  ],
};

const buildExpenseLines = (task) => {
  const lines = [];
  if (Array.isArray(task.expenses) && task.expenses.length > 0) {
    task.expenses.forEach((ex, i) => {
      const amt = ex.amount != null ? parseFloat(ex.amount) : NaN;
      if (!Number.isFinite(amt) || amt < 0) return;
      lines.push({
        description: ex.description != null && String(ex.description).trim() !== '' ? String(ex.description).trim() : null,
        amount: amt,
        sort_order: i,
        evidence_path: ex.evidencePath || ex.evidence_path || null,
        evidence_file_name: ex.evidenceFileName || ex.evidence_file_name || null,
      });
    });
  } else if (task.expense != null && task.expense !== '') {
    const v = parseFloat(task.expense);
    if (Number.isFinite(v) && v >= 0) {
      lines.push({ description: null, amount: v, sort_order: 0 });
    }
  }
  const sum = lines.length > 0 ? lines.reduce((s, e) => s + e.amount, 0) : null;
  return { expenseLines: lines, expenseTotal: sum };
};

/**
 * Resolve the assignee list for a task. Accepts the new `assigneeIds` array
 * (preferred) or the legacy single `assignedTo`, validates each id is an
 * active tenant user, and de-duplicates. Returns an array (possibly empty).
 */
const resolveAssigneeIds = async (tenantId, task, transaction) => {
  let ids;
  if (Array.isArray(task.assigneeIds)) {
    ids = task.assigneeIds;
  } else if (task.assignedTo != null && task.assignedTo !== '') {
    ids = [task.assignedTo];
  } else {
    ids = [];
  }
  ids = [...new Set(ids.map((v) => parseInt(v, 10)).filter((v) => Number.isFinite(v)))];
  if (ids.length === 0) return [];

  const users = await db.User.findAll({
    where: { id: { [Op.in]: ids }, tenant_id: tenantId, status: 'active' },
    attributes: ['id'],
    transaction,
  });
  const validIds = new Set(users.map((u) => u.id));
  const invalid = ids.filter((id) => !validIds.has(id));
  if (invalid.length) throw ApiError.badRequest('One or more assigned users were not found');
  return ids;
};

const resolveTaskPayload = async (tenantId, task, transaction) => {
  let typeOfWork = task.typeOfWork != null && task.typeOfWork !== '' ? String(task.typeOfWork).trim() : null;
  let workTypeId = task.workTypeId != null ? parseInt(task.workTypeId, 10) : null;
  if (Number.isFinite(workTypeId)) {
    const wt = await db.WorkType.findOne({ where: { id: workTypeId, tenant_id: tenantId }, transaction });
    if (!wt) throw ApiError.badRequest('Work type not found');
    typeOfWork = wt.name;
  } else {
    workTypeId = null;
  }

  // One driver per task; any number of helpers work under that driver. If `helperIds` is not sent, extra
  // legacy assignees (the old multi-select) are kept as helpers so nothing is lost.
  const allIds = await resolveAssigneeIds(tenantId, task, transaction);
  const driverId = allIds[0] ?? null;
  const assigneeIds = driverId ? [driverId] : [];
  const helperSource = Array.isArray(task.helperIds)
    ? await resolveAssigneeIds(tenantId, { assigneeIds: task.helperIds }, transaction)
    : allIds.slice(1);
  const helperIds = helperSource.filter((id) => id !== driverId);

  const status = task.status || 'not_started';
  const { expenseLines, expenseTotal } = buildExpenseLines(task);
  // Rented labour and vehicles are only touched when the caller sends them.
  const clean = (list, keys) => list
    .map((r) => Object.fromEntries(keys.map((k) => [k, String(r?.[k] ?? '').trim().slice(0, 150)])))
    .filter((r) => r[keys[0]]);
  const rentals = {};
  if (Array.isArray(task.rentalLabours)) rentals.rental_labours = clean(task.rentalLabours, ['name', 'phone', 'company']);
  if (Array.isArray(task.rentalVehicles)) rentals.rental_vehicles = clean(task.rentalVehicles, ['description', 'plate', 'supplier']);
  return {
    payload: {
      ...rentals,
      type_of_work: typeOfWork,
      work_type_id: workTypeId,
      expense: expenseTotal,
      estimated_duration: task.estimatedDuration || null,
      start_date: task.startDate || null,
      end_date: task.endDate || null,
      // Legacy single-assignee column mirrors the first assignee, for back-compat reads
      // (e.g. the driver app's `assigned_to: userId` lookup).
      assigned_to: assigneeIds[0] ?? null,
      status,
      notes: task.notes || null,
    },
    expenseLines,
    assigneeIds,
    helperIds,
  };
};

/** Replace a task's assignee rows: the one driver (role "driver") plus any helpers (role "helper"). */
const syncTaskAssignees = async (taskId, assigneeIds, transaction, helperIds = []) => {
  await db.WorkOrderTaskAssignee.destroy({ where: { task_id: taskId }, transaction });
  const rows = [
    ...assigneeIds.map((user_id) => ({ task_id: taskId, user_id, role: 'driver' })),
    ...helperIds.map((user_id) => ({ task_id: taskId, user_id, role: 'helper' })),
  ];
  if (rows.length > 0) await db.WorkOrderTaskAssignee.bulkCreate(rows, { transaction });
};

const syncTaskExpenses = async (taskId, expenseLines, transaction) => {
  const existing = await db.WorkOrderTaskExpense.findAll({
    where: { work_order_task_id: taskId },
    order: [['sort_order', 'ASC'], ['id', 'ASC']],
    transaction,
  });
  const existingIds = existing.map((e) => e.id);
  const ledgerRows = existingIds.length
    ? await db.Expense.findAll({
      where: { work_order_task_expense_id: { [Op.in]: existingIds } },
      attributes: ['work_order_task_expense_id'],
      transaction,
    })
    : [];
  const linkedIds = new Set(ledgerRows.map((r) => r.work_order_task_expense_id));

  if (linkedIds.size > 0) {
    for (let i = 0; i < expenseLines.length; i += 1) {
      const line = expenseLines[i];
      const row = existing[i];
      if (row) {
        await row.update({
          description: line.description,
          amount: line.amount,
          sort_order: line.sort_order ?? i,
          evidence_path: line.evidence_path ?? row.evidence_path,
          evidence_file_name: line.evidence_file_name ?? row.evidence_file_name,
        }, { transaction });
      } else {
        await db.WorkOrderTaskExpense.create({
          work_order_task_id: taskId,
          description: line.description,
          amount: line.amount,
          sort_order: line.sort_order ?? i,
          evidence_path: line.evidence_path || null,
          evidence_file_name: line.evidence_file_name || null,
        }, { transaction });
      }
    }
    return;
  }

  await db.WorkOrderTaskExpense.destroy({ where: { work_order_task_id: taskId }, transaction });
  if (expenseLines.length > 0) {
    await db.WorkOrderTaskExpense.bulkCreate(
      expenseLines.map((line) => ({
        work_order_task_id: taskId,
        description: line.description,
        amount: line.amount,
        sort_order: line.sort_order,
        evidence_path: line.evidence_path || null,
        evidence_file_name: line.evidence_file_name || null,
      })),
      { transaction }
    );
  }
};

const safeDeleteTask = async (taskId, transaction) => {
  const expenseRows = await db.WorkOrderTaskExpense.findAll({
    where: { work_order_task_id: taskId },
    attributes: ['id'],
    transaction,
  });
  const expenseIds = expenseRows.map((e) => e.id);
  if (expenseIds.length) {
    const ledgerCount = await db.Expense.count({
      where: { work_order_task_expense_id: { [Op.in]: expenseIds } },
      transaction,
    });
    if (ledgerCount > 0) {
      throw ApiError.badRequest('Cannot remove a task that has linked accounting expenses');
    }
    await db.WorkOrderTaskExpense.destroy({ where: { work_order_task_id: taskId }, transaction });
  }
  await db.WorkOrderTask.destroy({ where: { id: taskId }, transaction });
};

const updateTaskInPlace = async (tenantId, taskId, task, transaction, sortOrder = null) => {
  const row = await db.WorkOrderTask.findOne({ where: { id: taskId }, transaction });
  if (!row) throw ApiError.badRequest('Task not found');
  const { payload, expenseLines, assigneeIds, helperIds } = await resolveTaskPayload(tenantId, task, transaction);
  const updatePayload = sortOrder !== null ? { ...payload, sort_order: sortOrder } : payload;
  await row.update(updatePayload, { transaction });
  await syncTaskExpenses(taskId, expenseLines, transaction);
  await syncTaskAssignees(taskId, assigneeIds, transaction, helperIds);
  return row;
};

const createTaskWithExpenses = async (tenantId, task, workOrderId, transaction, sortOrder = 0) => {
  const { payload, expenseLines, assigneeIds, helperIds } = await resolveTaskPayload(tenantId, task, transaction);
  const created = await db.WorkOrderTask.create({ ...payload, work_order_id: workOrderId, sort_order: sortOrder }, { transaction });
  await syncTaskAssignees(created.id, assigneeIds, transaction, helperIds);
  if (expenseLines.length > 0) {
    await db.WorkOrderTaskExpense.bulkCreate(
      expenseLines.map((line) => ({
        work_order_task_id: created.id,
        description: line.description,
        amount: line.amount,
        sort_order: line.sort_order,
      })),
      { transaction }
    );
  }
  return created;
};

const dateKey = (d) => (d ? String(d).slice(0, 10) : null);

/** Lightweight per-WO progress rollup so list cards don't need task detail. */
const summarizeTasks = (tasks, today) => {
  let completed = 0; let inProgress = 0; let overdue = 0; let nextDue = null;
  tasks.forEach((t) => {
    if (t.status === 'completed') { completed += 1; return; }
    if (t.status === 'in_progress') inProgress += 1;
    const end = dateKey(t.end_date);
    if (end && end < today) overdue += 1;
    if (end && (nextDue === null || end < nextDue)) nextDue = end;
  });
  return { total: tasks.length, completed, inProgress, overdue, nextDue };
};

const getAll = async (tenantId, filters = {}) => {
  const { offset, limit, search, dealId, status, overdue, assignedTo, unassigned, sort, dateFrom, dateTo } = filters;
  const where = { tenant_id: tenantId };
  applyCreatedAtFilter(where, dateFrom, dateTo);
  const today = new Date().toISOString().slice(0, 10);

  // Task-level filters (mobile): restrict to work orders that have a matching open task.
  const taskConds = [];
  if (overdue) taskConds.push({ status: { [Op.ne]: 'completed' }, end_date: { [Op.lt]: today } });
  if (unassigned) taskConds.push({ status: { [Op.ne]: 'completed' }, assigned_to: null });
  if (assignedTo) taskConds.push({ assigned_to: parseInt(assignedTo, 10) });
  if (taskConds.length) {
    const idSets = await Promise.all(taskConds.map((c) =>
      db.WorkOrderTask.findAll({ where: c, attributes: ['work_order_id'], group: ['work_order_id'], raw: true })
    ));
    let ids = null;
    idSets.forEach((rows) => {
      const set = new Set(rows.map((r) => r.work_order_id));
      ids = ids === null ? set : new Set([...ids].filter((x) => set.has(x)));
    });
    where.id = { [Op.in]: [...ids] };
  }

  if (dealId) where.deal_id = dealId;
  if (status) where.status = status;
  if (search) {
    const s = String(search).trim();
    where[Op.or] = [
      { title: { [Op.like]: `%${s}%` } },
    ];
  }

  const { count, rows } = await db.WorkOrder.findAndCountAll({
    where,
    include: [
      {
        model: db.Deal,
        as: 'deal',
        attributes: ['id', 'deal_number', 'title', 'status'],
        required: false,
      },
      {
        model: db.Quotation,
        as: 'quotation',
        attributes: ['id', 'status'],
        required: false,
      },
      {
        model: db.PurchaseOrder,
        as: 'sourcePurchaseOrder',
        attributes: ['id', 'status', 'document_type', 'company_id', 'supplier_id'],
        required: false,
      },
      taskInclude,
      { model: db.User, as: 'createdByUser', attributes: ['id', 'first_name', 'last_name'], required: false },
    ],
    offset,
    limit,
    order: sort === 'due' ? [['created_at', 'ASC']] : [['created_at', 'DESC']],
    distinct: true,
  });

  const workOrders = rows.map((r) => {
    const plain = r.get({ plain: true });
    plain.taskSummary = summarizeTasks(plain.tasks || [], today);
    return plain;
  });
  if (sort === 'due') {
    workOrders.sort((a, b) => {
      const da = a.taskSummary.nextDue || '9999-12-31';
      const db_ = b.taskSummary.nextDue || '9999-12-31';
      return da < db_ ? -1 : da > db_ ? 1 : 0;
    });
  }

  return { workOrders, total: count };
};

const getById = async (tenantId, workOrderId) => {
  const workOrder = await db.WorkOrder.findOne({
    where: { id: workOrderId, tenant_id: tenantId },
    include: [
      {
        model: db.Deal,
        as: 'deal',
        attributes: [
          'id', 'deal_number', 'title', 'status', 'deal_type', 'deal_date', 'description', 'notes',
          'container_type', 'location_type', 'wds_required', 'certificate_required', 'required_certificate_types', 'inspection_required',
          'custom_inspection', 'trakhees_inspection', 'dubai_municipality_inspection',
          'pickup_location', 'pickup_contact_name', 'pickup_contact_number',
          'downstream_partner_supplier_id', 'supplier_id', 'company_id', 'contact_id',
          'total', 'vat_percentage', 'vat_amount', 'subtotal', 'currency', 'is_rcm_applicable',
        ],
        include: [
          { model: db.Company, as: 'company', attributes: ['id', 'company_name'], required: false },
          { model: db.Supplier, as: 'supplier', attributes: ['id', 'company_name'], required: false },
          { model: db.Supplier, as: 'downstreamPartner', attributes: ['id', 'company_name'], required: false },
          { model: db.Contact, as: 'contact', attributes: ['id', 'first_name', 'last_name', 'email', 'phone'], required: false },
          { model: db.DealInspectionReport, as: 'inspectionReport', required: false },
        ],
        required: false,
      },
      {
        model: db.Quotation,
        as: 'quotation',
        attributes: ['id', 'status', 'quotation_date'],
        required: false,
      },
      {
        model: db.PurchaseOrder,
        as: 'sourcePurchaseOrder',
        attributes: ['id', 'status', 'document_type', 'po_date', 'company_id', 'supplier_id'],
        required: false,
        include: [
          { model: db.Company, as: 'company', attributes: ['id', 'company_name'], required: false },
          { model: db.Supplier, as: 'supplier', attributes: ['id', 'company_name'], required: false },
        ],
      },
      {
        model: db.PurchaseOrder,
        as: 'purchaseBills',
        required: false,
        separate: true,
        include: [
          { model: db.Company, as: 'company', attributes: ['id', 'company_name'], required: false },
          { model: db.Supplier, as: 'supplier', attributes: ['id', 'company_name'], required: false },
          {
            model: db.PurchaseOrderItem,
            as: 'items',
            include: [{ model: db.ProductService, as: 'productService', attributes: ['id', 'name'], required: false }],
          },
        ],
      },
      taskInclude,
      { model: db.User, as: 'createdByUser', attributes: ['id', 'first_name', 'last_name'], required: false },
    ],
  });
  if (!workOrder) throw ApiError.notFound('Work order not found');
  const plain = workOrder.get({ plain: true });
  const today = new Date().toISOString().slice(0, 10);
  (plain.tasks || []).forEach((t) => {
    const end = dateKey(t.end_date);
    t.isOverdue = t.status !== 'completed' && !!end && end < today;
  });
  plain.taskSummary = summarizeTasks(plain.tasks || [], today);
  return plain;
};

const create = async (tenantId, data, scope = {}) => {
  const { dealId, quotationId, purchaseOrderId, title, notes, status, tasks } = data;

  let resolvedDealId = dealId || null;
  let resolvedQuotationId = quotationId != null && quotationId !== '' ? parseInt(quotationId, 10) : null;
  let resolvedPurchaseOrderId = purchaseOrderId != null && purchaseOrderId !== '' ? parseInt(purchaseOrderId, 10) : null;

  if (resolvedQuotationId && resolvedPurchaseOrderId) {
    throw ApiError.badRequest('Specify only one of service quotation or purchase order');
  }
  if (!resolvedQuotationId && !resolvedPurchaseOrderId) {
    throw ApiError.badRequest('Work orders must be created from a service order or purchase order');
  }

  if (resolvedQuotationId) {
    if (!Number.isFinite(resolvedQuotationId)) {
      throw ApiError.badRequest('Invalid quotation');
    }
    const quotation = await db.Quotation.findOne({
      where: { id: resolvedQuotationId, tenant_id: tenantId },
    });
    if (!quotation) throw ApiError.badRequest('Quotation not found');
    if (String(quotation.status).toLowerCase() !== 'approved') {
      throw ApiError.badRequest('Service order must be approved before creating a work order');
    }
    const existingWo = await db.WorkOrder.findOne({
      where: { tenant_id: tenantId, quotation_id: resolvedQuotationId },
      attributes: ['id'],
    });
    if (existingWo) {
      throw ApiError.badRequest('A work order already exists for this quotation');
    }
    resolvedDealId = quotation.deal_id;
    if (dealId && Number(dealId) !== Number(quotation.deal_id)) {
      throw ApiError.badRequest('Deal does not match the quotation');
    }
  }

  if (resolvedPurchaseOrderId) {
    if (!Number.isFinite(resolvedPurchaseOrderId)) {
      throw ApiError.badRequest('Invalid purchase order');
    }
    const po = await db.PurchaseOrder.findOne({
      where: { id: resolvedPurchaseOrderId, tenant_id: tenantId },
    });
    if (!po) throw ApiError.badRequest('Purchase order not found');
    if (String(po.status).toLowerCase() !== 'approved') {
      throw ApiError.badRequest('Purchase order must be approved before creating a work order');
    }
    if (String(po.document_type).toLowerCase() === 'bill') {
      throw ApiError.badRequest('Work orders cannot be created from purchase bills');
    }
    const existingWo = await db.WorkOrder.findOne({
      where: { tenant_id: tenantId, purchase_order_id: resolvedPurchaseOrderId },
      attributes: ['id'],
    });
    if (existingWo) {
      throw ApiError.badRequest('A work order already exists for this purchase order');
    }
    resolvedDealId = po.deal_id;
    if (dealId && Number(dealId) !== Number(po.deal_id)) {
      throw ApiError.badRequest('Deal does not match the purchase order');
    }
  }

  if (!resolvedDealId) {
    throw ApiError.badRequest('Deal is required');
  }

  const deal = await db.Deal.findOne({ where: { id: resolvedDealId, tenant_id: tenantId } });
  if (!deal) throw ApiError.badRequest('Deal not found');

  const workOrder = await db.sequelize.transaction(async (t) => {
    const wo = await db.WorkOrder.create(
      {
        tenant_id: tenantId,
        deal_id: resolvedDealId,
        quotation_id: resolvedQuotationId,
        purchase_order_id: resolvedPurchaseOrderId,
        title: title || null,
        notes: notes || null,
        status: status || 'new',
        created_by: scope.userId || null,
      },
      { transaction: t }
    );

    if (tasks && tasks.length > 0) {
      for (let i = 0; i < tasks.length; i++) {
        await createTaskWithExpenses(tenantId, tasks[i], wo.id, t, i);
      }
    }

    return wo;
  });

  return getById(tenantId, workOrder.id);
};

const update = async (tenantId, workOrderId, data) => {
  const workOrder = await db.WorkOrder.findOne({ where: { id: workOrderId, tenant_id: tenantId } });
  if (!workOrder) throw ApiError.notFound('Work order not found');

  const prevStatus = workOrder.status;
  const nextStatus = data.status !== undefined ? data.status : prevStatus;

  if (nextStatus === 'completed' && prevStatus !== 'completed') {
    const incompleteTasks = await db.WorkOrderTask.count({
      where: { work_order_id: workOrderId, status: { [db.Sequelize.Op.ne]: 'completed' } },
    });
    if (incompleteTasks > 0) {
      throw ApiError.badRequest(`Cannot complete work order: ${incompleteTasks} task(s) are not yet completed`);
    }
  }

  await db.sequelize.transaction(async (t) => {
    await workOrder.update(
      {
        title: data.title !== undefined ? data.title : workOrder.title,
        notes: data.notes !== undefined ? data.notes : workOrder.notes,
        status: data.status !== undefined ? data.status : workOrder.status,
        deal_id: data.dealId !== undefined ? data.dealId : workOrder.deal_id,
      },
      { transaction: t }
    );

    if (data.tasks !== undefined) {
      const existingTasks = await db.WorkOrderTask.findAll({
        where: { work_order_id: workOrderId },
        transaction: t,
      });
      const existingById = new Map(existingTasks.map((row) => [row.id, row]));
      const keptIds = new Set();

      for (let i = 0; i < data.tasks.length; i++) {
        const task = data.tasks[i];
        const taskId = task.id != null ? parseInt(task.id, 10) : null;
        if (taskId && existingById.has(taskId)) {
          keptIds.add(taskId);
          await updateTaskInPlace(tenantId, taskId, task, t, i);
        } else {
          await createTaskWithExpenses(tenantId, task, workOrderId, t, i);
        }
      }

      for (const existing of existingTasks) {
        if (!keptIds.has(existing.id)) {
          await safeDeleteTask(existing.id, t);
        }
      }
    }
  });

  // Notify accounts team if any tasks have new expense lines
  if (Array.isArray(data.tasks) && data.tasks.some(t => buildExpenseLines(t).expenseLines.length > 0)) {
    const actorUser = data._actorUser || null;
    const firstExpenseTask = data.tasks.find(t => buildExpenseLines(t).expenseLines.length > 0);
    notificationService.notifyExpenseSubmitted(tenantId, workOrderId, firstExpenseTask?.title || '', actorUser).catch(() => {});
  }

  if (prevStatus !== 'completed' && nextStatus === 'completed') {
    try {
      await purchaseOrderService.ensurePurchaseBillForWorkOrder(tenantId, workOrderId);
    } catch (err) {
      console.warn('[WO] purchase bill auto-create skipped:', err.message);
    }
    try {
      await grnService.ensureGrnForWorkOrder(tenantId, workOrderId, null);
    } catch (err) {
      console.warn('[WO] GRN auto-create skipped:', err.message);
    }
  }

  return getById(tenantId, workOrderId);
};

const updateTaskStatus = async (tenantId, workOrderId, taskId, status) => {
  const workOrder = await db.WorkOrder.findOne({ where: { id: workOrderId, tenant_id: tenantId } });
  if (!workOrder) throw ApiError.notFound('Work order not found');
  const task = await db.WorkOrderTask.findOne({ where: { id: taskId, work_order_id: workOrderId } });
  if (!task) throw ApiError.notFound('Task not found');
  await task.update({ status });
  // A pickup with a fleet vehicle keeps its trip in step when operations changes the status here.
  if (task.vehicle_id) {
    const fleetTrips = require('./fleet/trip.service');
    if (status === 'in_progress') await fleetTrips.pickupStarted(tenantId, task.id);
    if (status === 'completed') await fleetTrips.pickupCompleted(tenantId, task.id, {});
  }
  return task;
};

const updateTaskNotes = async (tenantId, workOrderId, taskId, notes) => {
  const workOrder = await db.WorkOrder.findOne({ where: { id: workOrderId, tenant_id: tenantId } });
  if (!workOrder) throw ApiError.notFound('Work order not found');
  const task = await db.WorkOrderTask.findOne({ where: { id: taskId, work_order_id: workOrderId } });
  if (!task) throw ApiError.notFound('Task not found');
  await task.update({ notes: notes || null });
  return task;
};

/** `assigneeIds` (array) is preferred; a bare `assignedTo` id is accepted for back-compat. */
const updateTaskAssignment = async (tenantId, workOrderId, taskId, assignedToOrIds, helperIdsIn) => {
  const workOrder = await db.WorkOrder.findOne({ where: { id: workOrderId, tenant_id: tenantId } });
  if (!workOrder) throw ApiError.notFound('Work order not found');
  const task = await db.WorkOrderTask.findOne({ where: { id: taskId, work_order_id: workOrderId } });
  if (!task) throw ApiError.notFound('Task not found');

  const taskLike = Array.isArray(assignedToOrIds) ? { assigneeIds: assignedToOrIds } : { assignedTo: assignedToOrIds };
  const allIds = await resolveAssigneeIds(tenantId, taskLike);
  const driverIds = allIds.slice(0, 1);
  // Callers that only send the driver (the quick "Assign to driver" dialog) keep the helpers already on the task.
  const keptHelpers = Array.isArray(helperIdsIn) || allIds.length > 1 ? null
    : (await db.WorkOrderTaskAssignee.findAll({ where: { task_id: taskId, role: 'helper' }, attributes: ['user_id'] })).map((r) => r.user_id);
  const helperSource = Array.isArray(helperIdsIn) ? await resolveAssigneeIds(tenantId, { assigneeIds: helperIdsIn }) : (keptHelpers || allIds.slice(1));
  const helperIds = helperSource.filter((id) => id !== driverIds[0]);
  const assigneeIds = driverIds;

  await db.sequelize.transaction(async (t) => {
    await task.update({ assigned_to: assigneeIds[0] ?? null }, { transaction: t });
    await syncTaskAssignees(taskId, assigneeIds, t, helperIds);
  });

  const updated = await db.WorkOrderTask.findOne({
    where: { id: taskId },
    include: [
      { model: db.User, as: 'assignedUser', attributes: ['id', 'first_name', 'last_name', 'email'], required: false },
      { model: db.User, as: 'assignees', attributes: ['id', 'first_name', 'last_name', 'email'], required: false, through: { attributes: [] } },
      { model: db.WorkOrderTaskAssignee, as: 'assigneeRows', attributes: ['user_id', 'role'], required: false },
    ],
  });
  return updated;
};

/**
 * Replace a single task's expense lines without re-sending the whole work order.
 * Lines already posted to the accounting ledger stay locked (see syncTaskExpenses).
 */
const updateTaskExpenses = async (tenantId, workOrderId, taskId, expenses, actorUser = null) => {
  const workOrder = await db.WorkOrder.findOne({ where: { id: workOrderId, tenant_id: tenantId } });
  if (!workOrder) throw ApiError.notFound('Work order not found');
  const task = await db.WorkOrderTask.findOne({ where: { id: taskId, work_order_id: workOrderId } });
  if (!task) throw ApiError.notFound('Task not found');
  if (!Array.isArray(expenses)) throw ApiError.badRequest('expenses must be an array');

  const { expenseLines, expenseTotal } = buildExpenseLines({ expenses });
  await db.sequelize.transaction(async (t) => {
    await syncTaskExpenses(taskId, expenseLines, t);
    await task.update({ expense: expenseTotal }, { transaction: t });
  });

  if (expenseLines.length > 0) {
    notificationService.notifyExpenseSubmitted(tenantId, workOrderId, task.type_of_work || '', actorUser).catch(() => {});
  }

  return db.WorkOrderTaskExpense.findAll({
    where: { work_order_task_id: taskId },
    order: [['sort_order', 'ASC'], ['id', 'ASC']],
    include: [{ model: db.Expense, as: 'ledgerExpense', required: false, attributes: ['id', 'category', 'amount', 'expense_date', 'reference'] }],
  });
};

const remove = async (tenantId, workOrderId) => {
  const workOrder = await db.WorkOrder.findOne({ where: { id: workOrderId, tenant_id: tenantId } });
  if (!workOrder) throw ApiError.notFound('Work order not found');
  await db.WorkOrderTask.destroy({ where: { work_order_id: workOrderId } });
  await workOrder.destroy();
};

/** Shared lookup used by the task evidence (file) endpoints below. */
const findTaskInWorkOrder = async (tenantId, workOrderId, taskId) => {
  const workOrder = await db.WorkOrder.findOne({ where: { id: workOrderId, tenant_id: tenantId } });
  if (!workOrder) throw ApiError.notFound('Work order not found');
  const task = await db.WorkOrderTask.findOne({ where: { id: taskId, work_order_id: workOrderId } });
  if (!task) throw ApiError.notFound('Task not found');
  return { workOrder, task };
};

/**
 * Add evidence files to a task — typically submitted at task completion, but
 * allowed at any time (status is not checked) so Operations can add evidence
 * before formally marking the task complete.
 */
const addTaskFiles = async (tenantId, workOrderId, taskId, files) => {
  await findTaskInWorkOrder(tenantId, workOrderId, taskId);
  if (!files || files.length === 0) return [];
  const rows = await db.WorkOrderTaskFile.bulkCreate(
    files.map((f) => ({ task_id: taskId, image_url: f.imageUrl, original_name: f.originalName }))
  );
  return rows;
};

const listTaskFiles = async (tenantId, workOrderId, taskId) => {
  await findTaskInWorkOrder(tenantId, workOrderId, taskId);
  return db.WorkOrderTaskFile.findAll({ where: { task_id: taskId }, order: [['id', 'DESC']] });
};

const deleteTaskFile = async (tenantId, workOrderId, taskId, fileId) => {
  await findTaskInWorkOrder(tenantId, workOrderId, taskId);
  const file = await db.WorkOrderTaskFile.findOne({ where: { id: fileId, task_id: taskId } });
  if (!file) throw ApiError.notFound('Evidence file not found');
  await file.destroy();
};

/**
 * Copy a task's evidence file(s) into a Certificate Management request as
 * `destruction_photo` attachments — the bridge between work-order evidence
 * and the Certificate Management module. The certificate request must
 * already exist (created from the deal, as usual) and belong to the same
 * tenant; it does not need to belong to the same deal as the work order,
 * since Operations may be consolidating evidence across related requests,
 * but the common case is the work order's own deal.
 */
const linkTaskFileToCertificate = async (tenantId, workOrderId, taskId, fileId, certificateRequestId) => {
  await findTaskInWorkOrder(tenantId, workOrderId, taskId);
  const file = await db.WorkOrderTaskFile.findOne({ where: { id: fileId, task_id: taskId } });
  if (!file) throw ApiError.notFound('Evidence file not found');

  const request = await db.CertificateRequest.findOne({ where: { id: certificateRequestId, tenant_id: tenantId } });
  if (!request) throw ApiError.notFound('Certificate request not found');

  const relativePath = String(file.image_url || '').replace(/^\/uploads\//, '');
  const attachment = await db.CertificateRequestAttachment.create({
    certificate_request_id: request.id,
    file_path: relativePath,
    file_name: file.original_name || null,
    file_type: 'destruction_photo',
    photo_stage: 'destruction_in_progress',
    source_task_file_id: file.id,
  });
  return attachment;
};

module.exports = {
  getAll, getById, create, update, updateTaskStatus, updateTaskNotes, updateTaskAssignment, updateTaskExpenses, remove,
  addTaskFiles, listTaskFiles, deleteTaskFile, linkTaskFileToCertificate,
};
