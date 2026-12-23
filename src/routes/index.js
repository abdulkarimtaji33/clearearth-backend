/**
 * Main Routes Index
 */
const express = require('express');
const router = express.Router();

// Import route modules
const authRoutes = require('./auth.routes');
const userRoutes = require('./user.routes');
const roleRoutes = require('./role.routes');
const contactRoutes = require('./contact.routes');
const companyRoutes = require('./company.routes');
const supplierRoutes = require('./supplier.routes');
const leadRoutes = require('./lead.routes');
const productServiceRoutes = require('./productService.routes');
const dealRoutes = require('./deal.routes');
const dropdownRoutes = require('./dropdown.routes');
const dropdownAdminRoutes = require('./dropdownAdmin.routes');
const materialTypeRoutes = require('./materialType.routes');
const uploadRoutes = require('./upload.routes');
const termsRoutes = require('./termsAndConditions.routes');
const quotationRoutes = require('./quotation.routes');
const proformaInvoiceRoutes = require('./proformaInvoice.routes');
const taxInvoiceRoutes = require('./taxInvoice.routes');
const purchaseOrderRoutes = require('./purchaseOrder.routes');
const inspectionRequestRoutes = require('./inspectionRequest.routes');
const workOrderRoutes = require('./workOrder.routes');
const workTypeRoutes = require('./workType.routes');
const expenseCategoryRoutes = require('./expenseCategory.routes');
const pdfRoutes = require('./pdf.routes');
const tenantRoutes = require('./tenant.routes');
const accountsRoutes = require('./accounts.routes');
const receivablesRoutes = require('./receivables.routes');
const payablesRoutes = require('./payables.routes');
const vendorBillRoutes = require('./vendorBill.routes');
const creditNoteRoutes = require('./creditNote.routes');
const supplierDebitNoteRoutes = require('./supplierDebitNote.routes');
const supplierAdvanceRoutes = require('./supplierAdvance.routes');
const cashBankRoutes = require('./cashBank.routes');
const chartOfAccountsRoutes = require('./chartOfAccounts.routes');
const journalRoutes = require('./journal.routes');
const reportsRoutes = require('./reports.routes');
const fiscalYearRoutes = require('./fiscalYear.routes');
const notificationRoutes = require('./notification.routes');
const grnRoutes = require('./grn.routes');
const warehouseRoutes = require('./warehouse.routes');
const assetRoutes = require('./asset.routes');
const fleetRoutes = require('./fleet.routes');
const outboundRoutes = require('./outbound.routes');
const pickupReportRoutes = require('./pickupReport.routes');
const registerRoutes = require('./register.routes');
const certificateRoutes = require('./certificate.routes');
const driverRoutes = require('./driver.routes');
const dashboardRoutes = require('./dashboard.routes');
const locationShareRoutes = require('./locationShare.routes');
const commissionRoutes = require('./commission.routes');
const inspectionLocationShareRoutes = require('./inspectionLocationShare.routes');
const hrDepartmentRoutes = require('./department.routes');
const hrEmployeeRoutes = require('./employee.routes');
const hrAttendanceRoutes = require('./attendance.routes');
const hrLeaveRoutes = require('./leave.routes');
const hrPayrollRoutes = require('./payroll.routes');

// PDF routes - must be before resource mounts so /quotations/:id/pdf matches
router.use(pdfRoutes);

// API info endpoint
router.get('/', (req, res) => {
  res.json({
    message: 'ClearEarth ERP API',
    version: '1.0.0',
    endpoints: {
      auth: '/auth',
      users: '/users',
      roles: '/roles',
      contacts: '/contacts',
      companies: '/companies',
      suppliers: '/suppliers',
      leads: '/leads',
      products: '/products',
      deals: '/deals',
      dropdowns: '/dropdowns',
      terms: '/terms',
      quotations: '/quotations',
      'proforma-invoices': '/proforma-invoices',
      'tax-invoices': '/tax-invoices',
      'purchase-orders': '/purchase-orders',
      'inspection-requests': '/inspection-requests',
      'work-orders': '/work-orders',
      'work-types': '/work-types',
      tenants: '/tenants',
      accounts: '/accounts',
      receivables: '/receivables',
      payables: '/payables',
      'vendor-bills': '/vendor-bills',
      'credit-notes': '/credit-notes',
      'accounts-expenses': '/accounts/expenses',
    },
  });
});

// Mount routes
router.use('/auth', authRoutes);
router.use('/users', userRoutes);
router.use('/roles', roleRoutes);
router.use('/contacts', contactRoutes);
router.use('/companies', companyRoutes);
router.use('/suppliers', supplierRoutes);
router.use('/leads', leadRoutes);
router.use('/products', productServiceRoutes);
router.use('/deals', dealRoutes);
router.use('/dropdowns', dropdownRoutes);
router.use('/dropdown-admin', dropdownAdminRoutes);
router.use('/material-types', materialTypeRoutes);
router.use('/upload', uploadRoutes);
router.use('/terms', termsRoutes);
router.use('/quotations', quotationRoutes);
router.use('/proforma-invoices', proformaInvoiceRoutes);
router.use('/tax-invoices', taxInvoiceRoutes);
router.use('/purchase-orders', purchaseOrderRoutes);
router.use('/inspection-requests', inspectionRequestRoutes);
router.use('/work-orders', workOrderRoutes);
router.use('/work-types', workTypeRoutes);
router.use('/expense-categories', expenseCategoryRoutes);
router.use('/tenants', tenantRoutes);
router.use('/accounts', accountsRoutes);
router.use('/receivables', receivablesRoutes);
router.use('/payables', payablesRoutes);
router.use('/vendor-bills', vendorBillRoutes);
router.use('/credit-notes', creditNoteRoutes);
router.use('/supplier-debit-notes', supplierDebitNoteRoutes);
router.use('/supplier-advances', supplierAdvanceRoutes);
router.use('/cash-bank', cashBankRoutes);
router.use('/chart-of-accounts', chartOfAccountsRoutes);
router.use('/journal', journalRoutes);
router.use('/reports', reportsRoutes);
router.use('/fiscal-years', fiscalYearRoutes);
router.use('/notifications', notificationRoutes);
router.use('/grn', grnRoutes);
router.use('/warehouse', warehouseRoutes);
router.use('/assets', assetRoutes);
router.use('/fleet', fleetRoutes);
router.use('/outbound', outboundRoutes);
router.use('/pickup-reports', pickupReportRoutes);
router.use('/registers', registerRoutes);
// certificate.routes.js mounts both /certificate-requests and /certificates itself.
router.use('/', certificateRoutes);
router.use('/driver', driverRoutes);
router.use('/dashboard', dashboardRoutes);
router.use('/location-share', locationShareRoutes);
router.use('/hr/departments', hrDepartmentRoutes);
router.use('/hr/employees', hrEmployeeRoutes);
router.use('/hr/attendance', hrAttendanceRoutes);
router.use('/hr/leave', hrLeaveRoutes);
router.use('/hr/payroll', hrPayrollRoutes);
router.use('/commissions', commissionRoutes);
router.use('/inspection-location-share', inspectionLocationShareRoutes);

module.exports = router;
