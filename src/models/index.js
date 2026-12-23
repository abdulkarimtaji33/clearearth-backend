/**
 * Models Index - Initialize all models and associations
 */
const { sequelize, Sequelize } = require('../database');
const { DataTypes } = Sequelize;

// Import models
const Tenant = require('./Tenant')(sequelize, DataTypes);
const User = require('./User')(sequelize, DataTypes);
const Role = require('./Role')(sequelize, DataTypes);
const Permission = require('./Permission')(sequelize, DataTypes);
const RolePermission = require('./RolePermission')(sequelize, DataTypes);
const AuditLog = require('./AuditLog')(sequelize, DataTypes);
const ErrorLog = require('./ErrorLog')(sequelize, DataTypes);
const Notification = require('./Notification')(sequelize, DataTypes);
const UserPushToken = require('./UserPushToken')(sequelize, DataTypes);
const UserPermissionOverride = require('./UserPermissionOverride')(sequelize, DataTypes);
const RoleDataScope = require('./RoleDataScope')(sequelize, DataTypes);
const RoleFieldRule = require('./RoleFieldRule')(sequelize, DataTypes);
const AccessAuditLog = require('./AccessAuditLog')(sequelize, DataTypes);
const Asset = require('./Asset')(sequelize, DataTypes);
const AssetPhoto = require('./AssetPhoto')(sequelize, DataTypes);
const AssetEvent = require('./AssetEvent')(sequelize, DataTypes);

// Contacts, Companies & Suppliers
const Contact = require('./Contact')(sequelize, DataTypes);
const CompanyContact = require('./CompanyContact')(sequelize, DataTypes);
const Company = require('./Company')(sequelize, DataTypes);
const SupplierContact = require('./SupplierContact')(sequelize, DataTypes);
const Supplier = require('./Supplier')(sequelize, DataTypes);

// CRM
const Lead = require('./Lead')(sequelize, DataTypes);

// Products & Services
const ProductService = require('./ProductService')(sequelize, DataTypes);

// Deals
const Deal = require('./Deal')(sequelize, DataTypes);
const DealItem = require('./DealItem')(sequelize, DataTypes);
const DealWds = require('./DealWds')(sequelize, DataTypes);
const DealWdsAttachment = require('./DealWdsAttachment')(sequelize, DataTypes);
const DealInspectionRequest = require('./DealInspectionRequest')(sequelize, DataTypes);
const DealInspectionReport = require('./DealInspectionReport')(sequelize, DataTypes);
const DealImage = require('./DealImage')(sequelize, DataTypes);
const DealTerm = require('./DealTerm')(sequelize, DataTypes);
const DealLocationToken = require('./DealLocationToken')(sequelize, DataTypes);
const MaterialType = require('./MaterialType')(sequelize, DataTypes);

// Terms and Conditions
const TermsAndConditions = require('./termsAndConditions.model')(sequelize, DataTypes);

// Dropdown Tables
const Designation = require('./Designation')(sequelize, DataTypes);
const IndustryType = require('./IndustryType')(sequelize, DataTypes);
const UaeCity = require('./UaeCity')(sequelize, DataTypes);
const Country = require('./Country')(sequelize, DataTypes);
const LeadSource = require('./LeadSource')(sequelize, DataTypes);
const ContactRole = require('./ContactRole')(sequelize, DataTypes);
const ServiceInterest = require('./ServiceInterest')(sequelize, DataTypes);
const ProductCategory = require('./ProductCategory')(sequelize, DataTypes);
const UnitOfMeasure = require('./UnitOfMeasure')(sequelize, DataTypes);
const DealStatus = require('./DealStatus')(sequelize, DataTypes);
const PaymentStatus = require('./PaymentStatus')(sequelize, DataTypes);
const Status = require('./Status')(sequelize, DataTypes);
const QuotationStatus = require('./QuotationStatus')(sequelize, DataTypes);
const PurchaseOrderStatus = require('./PurchaseOrderStatus')(sequelize, DataTypes);

// Quotations & Purchase Orders
const Quotation = require('./Quotation')(sequelize, DataTypes);
const ProformaInvoice = require('./ProformaInvoice')(sequelize, DataTypes);
const ProformaInvoiceItem = require('./ProformaInvoiceItem')(sequelize, DataTypes);
const TaxInvoice = require('./TaxInvoice')(sequelize, DataTypes);
const TaxInvoiceItem = require('./TaxInvoiceItem')(sequelize, DataTypes);
const PurchaseOrder = require('./PurchaseOrder')(sequelize, DataTypes);
const PurchaseOrderItem = require('./PurchaseOrderItem')(sequelize, DataTypes);
const PurchaseOrderTerm = require('./PurchaseOrderTerm')(sequelize, DataTypes);

// Operations
const WorkOrder = require('./WorkOrder')(sequelize, DataTypes);
const WorkOrderTask = require('./WorkOrderTask')(sequelize, DataTypes);
const WorkOrderTaskExpense = require('./WorkOrderTaskExpense')(sequelize, DataTypes);
const WorkOrderTaskAssignee = require('./WorkOrderTaskAssignee')(sequelize, DataTypes);
const WorkOrderTaskFile = require('./WorkOrderTaskFile')(sequelize, DataTypes);
const Expense = require('./Expense')(sequelize, DataTypes);
const ExpenseCategory = require('./ExpenseCategory')(sequelize, DataTypes);
const VendorBill = require('./VendorBill')(sequelize, DataTypes);
const CreditNote = require('./CreditNote')(sequelize, DataTypes);
const SupplierDebitNote = require('./SupplierDebitNote')(sequelize, DataTypes);
const CashBankTransfer = require('./CashBankTransfer')(sequelize, DataTypes);
const BankReconciliation = require('./BankReconciliation')(sequelize, DataTypes);
const BankReconciliationItem = require('./BankReconciliationItem')(sequelize, DataTypes);
const SupplierAdvance = require('./SupplierAdvance')(sequelize, DataTypes);
const SupplierAdvanceApplication = require('./SupplierAdvanceApplication')(sequelize, DataTypes);
const StorageFacility = require('./StorageFacility')(sequelize, DataTypes);
const PickupRequest = require('./PickupRequest')(sequelize, DataTypes);
const QuotationCorrectionRequest = require('./QuotationCorrectionRequest')(sequelize, DataTypes);
const WarehouseTag = require('./WarehouseTag')(sequelize, DataTypes);
const WarehouseBatchTag = require('./WarehouseBatchTag')(sequelize, DataTypes);
const WarehouseBatch = require('./WarehouseBatch')(sequelize, DataTypes);
const WarehouseMovement = require('./WarehouseMovement')(sequelize, DataTypes);
const PickupNoteDetail = require('./PickupNoteDetail')(sequelize, DataTypes);
const PickupNoteItem = require('./PickupNoteItem')(sequelize, DataTypes);
const Outbound = require('./Outbound')(sequelize, DataTypes);
const OutboundItem = require('./OutboundItem')(sequelize, DataTypes);
const OutboundEvent = require('./OutboundEvent')(sequelize, DataTypes);
const WorkType = require('./WorkType')(sequelize, DataTypes);

// Accounting / GL
const FiscalYear = require('./FiscalYear')(sequelize, DataTypes);
const AccountingPeriod = require('./AccountingPeriod')(sequelize, DataTypes);
const ChartOfAccounts = require('./ChartOfAccounts')(sequelize, DataTypes);
const JournalEntry = require('./JournalEntry')(sequelize, DataTypes);
const JournalEntryLine = require('./JournalEntryLine')(sequelize, DataTypes);
const PaymentTransaction = require('./PaymentTransaction')(sequelize, DataTypes);
const Grn = require('./Grn')(sequelize, DataTypes);
const GrnItem = require('./GrnItem')(sequelize, DataTypes);
const GrnImage = require('./GrnImage')(sequelize, DataTypes);

// Certificate Management
const CertificateRequest = require('./CertificateRequest')(sequelize, DataTypes);
const CertificateRequestType = require('./CertificateRequestType')(sequelize, DataTypes);
const CertificateRequestAttachment = require('./CertificateRequestAttachment')(sequelize, DataTypes);
const Certificate = require('./Certificate')(sequelize, DataTypes);
const CertificateItem = require('./CertificateItem')(sequelize, DataTypes);
const CarbonFootprintFactor = require('./CarbonFootprintFactor')(sequelize, DataTypes);
const Inventory = require('./Inventory')(sequelize, DataTypes);

// HRM
const Department = require('./Department')(sequelize, DataTypes);
const Employee = require('./Employee')(sequelize, DataTypes);
const EmployeeSalaryStructure = require('./EmployeeSalaryStructure')(sequelize, DataTypes);
const AttendanceRecord = require('./AttendanceRecord')(sequelize, DataTypes);
const AttendanceRegularizationRequest = require('./AttendanceRegularizationRequest')(sequelize, DataTypes);
const LeaveType = require('./LeaveType')(sequelize, DataTypes);
const LeaveBalance = require('./LeaveBalance')(sequelize, DataTypes);
const LeaveRequest = require('./LeaveRequest')(sequelize, DataTypes);
const Holiday = require('./Holiday')(sequelize, DataTypes);
const PayrollRun = require('./PayrollRun')(sequelize, DataTypes);
const Payslip = require('./Payslip')(sequelize, DataTypes);

// Sales Commission
const CommissionSetting = require('./CommissionSetting')(sequelize, DataTypes);
const Commission = require('./Commission')(sequelize, DataTypes);

// Inspection Request Location Sharing
const DealInspectionLocationToken = require('./DealInspectionLocationToken')(sequelize, DataTypes);

// Expanded Employee Record (HRM)
const WorkLocation = require('./WorkLocation')(sequelize, DataTypes);
const EmployeeEmergencyContact = require('./EmployeeEmergencyContact')(sequelize, DataTypes);
const EmployeeDependent = require('./EmployeeDependent')(sequelize, DataTypes);
const EmployeeQualification = require('./EmployeeQualification')(sequelize, DataTypes);
const EmployeeSkill = require('./EmployeeSkill')(sequelize, DataTypes);
const EmployeeCertification = require('./EmployeeCertification')(sequelize, DataTypes);
const EmployeePreviousEmployment = require('./EmployeePreviousEmployment')(sequelize, DataTypes);
const DocumentType = require('./DocumentType')(sequelize, DataTypes);
const EmployeeDocument = require('./EmployeeDocument')(sequelize, DataTypes);
const EmployeeNote = require('./EmployeeNote')(sequelize, DataTypes);
const EmployeeHistory = require('./EmployeeHistory')(sequelize, DataTypes);
const ProfileChangeRequest = require('./ProfileChangeRequest')(sequelize, DataTypes);
const EmployeeAsset = require('./EmployeeAsset')(sequelize, DataTypes);

const fleetModels = require('./fleet.models')(sequelize, DataTypes);

// Create db object with all models
const db = {
  ...fleetModels,
  sequelize,
  Sequelize,
  Tenant,
  User,
  Role,
  Permission,
  RolePermission,
  AuditLog,
  ErrorLog,
  Notification,
  UserPushToken,
  UserPermissionOverride,
  RoleDataScope,
  RoleFieldRule,
  AccessAuditLog,
  Asset,
  AssetPhoto,
  AssetEvent,
  Contact,
  CompanyContact,
  Company,
  SupplierContact,
  Supplier,
  Lead,
  ProductService,
  Deal,
  DealItem,
  DealWds,
  DealWdsAttachment,
  DealInspectionRequest,
  DealInspectionReport,
  DealImage,
  DealTerm,
  DealLocationToken,
  MaterialType,
  TermsAndConditions,
  Designation,
  IndustryType,
  UaeCity,
  Country,
  LeadSource,
  ContactRole,
  ServiceInterest,
  ProductCategory,
  UnitOfMeasure,
  DealStatus,
  PaymentStatus,
  Status,
  QuotationStatus,
  PurchaseOrderStatus,
  Quotation,
  ProformaInvoice,
  ProformaInvoiceItem,
  TaxInvoice,
  TaxInvoiceItem,
  PurchaseOrder,
  PurchaseOrderItem,
  PurchaseOrderTerm,
  WorkOrder,
  WorkOrderTask,
  WorkOrderTaskExpense,
  WorkOrderTaskAssignee,
  WorkOrderTaskFile,
  Expense,
  ExpenseCategory,
  VendorBill,
  CreditNote,
  SupplierDebitNote,
  CashBankTransfer,
  BankReconciliation,
  BankReconciliationItem,
  SupplierAdvance,
  SupplierAdvanceApplication,
  StorageFacility,
  PickupRequest,
  QuotationCorrectionRequest,
  WarehouseTag,
  WarehouseBatchTag,
  WarehouseBatch,
  WarehouseMovement,
  PickupNoteDetail,
  PickupNoteItem,
  Outbound,
  OutboundItem,
  OutboundEvent,
  WorkType,
  FiscalYear,
  AccountingPeriod,
  ChartOfAccounts,
  JournalEntry,
  JournalEntryLine,
  PaymentTransaction,
  Grn,
  GrnItem,
  GrnImage,
  Inventory,
  Department,
  Employee,
  EmployeeSalaryStructure,
  AttendanceRecord,
  AttendanceRegularizationRequest,
  LeaveType,
  LeaveBalance,
  LeaveRequest,
  Holiday,
  PayrollRun,
  Payslip,
  CommissionSetting,
  Commission,
  DealInspectionLocationToken,
  WorkLocation,
  EmployeeEmergencyContact,
  EmployeeDependent,
  EmployeeQualification,
  EmployeeSkill,
  EmployeeCertification,
  EmployeePreviousEmployment,
  DocumentType,
  EmployeeDocument,
  EmployeeNote,
  EmployeeHistory,
  ProfileChangeRequest,
  EmployeeAsset,
  CertificateRequest,
  CertificateRequestType,
  CertificateRequestAttachment,
  Certificate,
  CertificateItem,
  CarbonFootprintFactor,
};

// Define Associations
Object.keys(db).forEach(modelName => {
  if (db[modelName].associate) {
    db[modelName].associate(db);
  }
});

module.exports = db;
