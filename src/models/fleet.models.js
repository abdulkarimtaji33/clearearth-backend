/**
 * Fleet models: vehicles, papers, drivers, trips, fuel, maintenance and costs.
 * One factory returns all of them so the module stays in one place; they are registered in models/index.js.
 */
module.exports = (sequelize, DataTypes) => {
  const D = DataTypes;
  const idCol = () => ({ type: D.INTEGER, primaryKey: true, autoIncrement: true });
  const tenantCol = () => ({ type: D.INTEGER, allowNull: false });
  const money = (nullable = true) => ({ type: D.DECIMAL(15, 2), allowNull: nullable, ...(nullable ? {} : { defaultValue: 0 }) });
  const def = (name, table, cols, opts = {}) => sequelize.define(name, { id: idCol(), tenant_id: tenantCol(), ...cols }, {
    tableName: table, timestamps: opts.timestamps !== false, paranoid: false, underscored: true, ...(opts.timestamps === false ? {} : {}),
  });

  // Costs entered here wait for Accounts: draft (not yet submitted) | pending | approved | rejected.
  const accounts = () => ({
    accounts_status: { type: D.STRING(20), allowNull: false, defaultValue: 'pending' },
    expense_id: { type: D.INTEGER, allowNull: true },
    approved_by: { type: D.INTEGER, allowNull: true },
    approved_at: { type: D.DATE, allowNull: true },
    rejection_reason: { type: D.TEXT, allowNull: true },
  });

  const FleetLookup = def('FleetLookup', 'fleet_lookups', {
    kind: { type: D.STRING(30), allowNull: false },
    name: { type: D.STRING(100), allowNull: false },
    value: { type: D.STRING(100), allowNull: true },
    display_order: { type: D.INTEGER, allowNull: false, defaultValue: 0 },
    is_active: { type: D.BOOLEAN, allowNull: false, defaultValue: true },
  });

  const Vehicle = def('Vehicle', 'vehicles', {
    code: { type: D.STRING(20), allowNull: false },
    plate_number: { type: D.STRING(30), allowNull: false },
    plate_source: { type: D.STRING(40), allowNull: true },
    plate_code: { type: D.STRING(10), allowNull: true },
    make: { type: D.STRING(100), allowNull: true },
    model: { type: D.STRING(100), allowNull: true },
    year: { type: D.INTEGER, allowNull: true },
    color: { type: D.STRING(40), allowNull: true },
    vin: { type: D.STRING(60), allowNull: true },
    engine_no: { type: D.STRING(60), allowNull: true },
    vehicle_type: { type: D.STRING(60), allowNull: true },
    fuel_type: { type: D.STRING(40), allowNull: true },
    ownership: { type: D.STRING(20), allowNull: false, defaultValue: 'owned' },
    lessor: { type: D.STRING(150), allowNull: true },
    lease_end: { type: D.DATEONLY, allowNull: true },
    capacity_kg: { type: D.DECIMAL(12, 2), allowNull: true },
    capacity_cbm: { type: D.DECIMAL(10, 2), allowNull: true },
    tank_litres: { type: D.DECIMAL(8, 2), allowNull: true },
    odometer: { type: D.DECIMAL(12, 1), allowNull: false, defaultValue: 0 },
    base_facility_id: { type: D.INTEGER, allowNull: true },
    default_driver_id: { type: D.INTEGER, allowNull: true },
    purchase_date: { type: D.DATEONLY, allowNull: true },
    purchase_price: money(),
    photo_url: { type: D.STRING(500), allowNull: true },
    status: { type: D.STRING(20), allowNull: false, defaultValue: 'available' },
    notes: { type: D.TEXT, allowNull: true },
    created_by: { type: D.INTEGER, allowNull: true },
    updated_by: { type: D.INTEGER, allowNull: true },
  });

  const FleetDriver = def('FleetDriver', 'fleet_drivers', {
    user_id: { type: D.INTEGER, allowNull: false },
    license_no: { type: D.STRING(60), allowNull: true },
    license_class: { type: D.STRING(40), allowNull: true },
    license_expiry: { type: D.DATEONLY, allowNull: true },
    license_file: { type: D.STRING(500), allowNull: true },
    emergency_contact_name: { type: D.STRING(150), allowNull: true },
    emergency_contact_phone: { type: D.STRING(40), allowNull: true },
    notes: { type: D.TEXT, allowNull: true },
  });

  const VehicleDocument = def('VehicleDocument', 'vehicle_documents', {
    vehicle_id: { type: D.INTEGER, allowNull: false },
    doc_type: { type: D.STRING(60), allowNull: false },
    doc_number: { type: D.STRING(100), allowNull: true },
    issuer: { type: D.STRING(150), allowNull: true },
    issue_date: { type: D.DATEONLY, allowNull: true },
    expiry_date: { type: D.DATEONLY, allowNull: true },
    remind_days: { type: D.INTEGER, allowNull: false, defaultValue: 30 },
    file_url: { type: D.STRING(500), allowNull: true },
    file_name: { type: D.STRING(255), allowNull: true },
    notes: { type: D.TEXT, allowNull: true },
    created_by: { type: D.INTEGER, allowNull: true },
  });

  const VehicleDriverAssignment = def('VehicleDriverAssignment', 'vehicle_driver_assignments', {
    vehicle_id: { type: D.INTEGER, allowNull: false },
    driver_id: { type: D.INTEGER, allowNull: false },
    from_date: { type: D.DATEONLY, allowNull: false },
    to_date: { type: D.DATEONLY, allowNull: true },
    note: { type: D.STRING(255), allowNull: true },
    created_by: { type: D.INTEGER, allowNull: true },
  }, { timestamps: false });

  const VehicleTrip = def('VehicleTrip', 'vehicle_trips', {
    vehicle_id: { type: D.INTEGER, allowNull: false },
    driver_id: { type: D.INTEGER, allowNull: true },
    purpose: { type: D.STRING(20), allowNull: false, defaultValue: 'pickup' },
    work_order_task_id: { type: D.INTEGER, allowNull: true },
    outbound_id: { type: D.INTEGER, allowNull: true },
    title: { type: D.STRING(255), allowNull: true },
    from_location: { type: D.STRING(255), allowNull: true },
    to_location: { type: D.STRING(255), allowNull: true },
    planned_start: { type: D.DATE, allowNull: true },
    planned_end: { type: D.DATE, allowNull: true },
    actual_start: { type: D.DATE, allowNull: true },
    actual_end: { type: D.DATE, allowNull: true },
    start_odometer: { type: D.DECIMAL(12, 1), allowNull: true },
    end_odometer: { type: D.DECIMAL(12, 1), allowNull: true },
    distance_km: { type: D.DECIMAL(10, 1), allowNull: true },
    load_qty: { type: D.STRING(80), allowNull: true },
    status: { type: D.STRING(20), allowNull: false, defaultValue: 'planned' },
    notes: { type: D.TEXT, allowNull: true },
    created_by: { type: D.INTEGER, allowNull: true },
  });

  const VehicleFuelLog = def('VehicleFuelLog', 'vehicle_fuel_logs', {
    vehicle_id: { type: D.INTEGER, allowNull: false },
    driver_id: { type: D.INTEGER, allowNull: true },
    trip_id: { type: D.INTEGER, allowNull: true },
    fuel_date: { type: D.DATEONLY, allowNull: false },
    odometer: { type: D.DECIMAL(12, 1), allowNull: true },
    litres: { type: D.DECIMAL(10, 2), allowNull: false },
    price_per_litre: { type: D.DECIMAL(10, 3), allowNull: true },
    net_amount: money(),
    vat_amount: money(false),
    total_amount: money(false),
    station: { type: D.STRING(150), allowNull: true },
    payment_method: { type: D.STRING(60), allowNull: true },
    full_tank: { type: D.BOOLEAN, allowNull: false, defaultValue: true },
    receipt_url: { type: D.STRING(500), allowNull: true },
    receipt_name: { type: D.STRING(255), allowNull: true },
    notes: { type: D.TEXT, allowNull: true },
    ...accounts(),
    created_by: { type: D.INTEGER, allowNull: true },
  });

  const VehicleServicePlan = def('VehicleServicePlan', 'vehicle_service_plans', {
    vehicle_id: { type: D.INTEGER, allowNull: false },
    name: { type: D.STRING(120), allowNull: false },
    every_km: { type: D.INTEGER, allowNull: true },
    every_months: { type: D.INTEGER, allowNull: true },
    last_done_date: { type: D.DATEONLY, allowNull: true },
    last_done_km: { type: D.DECIMAL(12, 1), allowNull: true },
    is_active: { type: D.BOOLEAN, allowNull: false, defaultValue: true },
  });

  const VehicleServiceRecord = def('VehicleServiceRecord', 'vehicle_service_records', {
    vehicle_id: { type: D.INTEGER, allowNull: false },
    plan_id: { type: D.INTEGER, allowNull: true },
    service_type: { type: D.STRING(60), allowNull: false },
    workshop: { type: D.STRING(150), allowNull: true },
    supplier_id: { type: D.INTEGER, allowNull: true },
    service_date: { type: D.DATEONLY, allowNull: false },
    odometer: { type: D.DECIMAL(12, 1), allowNull: true },
    description: { type: D.TEXT, allowNull: true },
    parts_cost: money(false),
    labour_cost: money(false),
    vat_amount: money(false),
    total_amount: money(false),
    invoice_url: { type: D.STRING(500), allowNull: true },
    invoice_name: { type: D.STRING(255), allowNull: true },
    downtime_start: { type: D.DATE, allowNull: true },
    downtime_end: { type: D.DATE, allowNull: true },
    status: { type: D.STRING(20), allowNull: false, defaultValue: 'scheduled' },
    ...accounts(),
    accounts_status: { type: D.STRING(20), allowNull: false, defaultValue: 'draft' },
    created_by: { type: D.INTEGER, allowNull: true },
  });

  const VehicleOtherCost = def('VehicleOtherCost', 'vehicle_other_costs', {
    vehicle_id: { type: D.INTEGER, allowNull: false },
    driver_id: { type: D.INTEGER, allowNull: true },
    category: { type: D.STRING(60), allowNull: false },
    cost_date: { type: D.DATEONLY, allowNull: false },
    amount: money(false),
    vat_amount: money(false),
    reference: { type: D.STRING(120), allowNull: true },
    description: { type: D.STRING(500), allowNull: true },
    file_url: { type: D.STRING(500), allowNull: true },
    file_name: { type: D.STRING(255), allowNull: true },
    ...accounts(),
    created_by: { type: D.INTEGER, allowNull: true },
  });

  const VehicleEvent = sequelize.define('VehicleEvent', {
    id: idCol(),
    tenant_id: tenantCol(),
    vehicle_id: { type: D.INTEGER, allowNull: false },
    action: { type: D.STRING(30), allowNull: false },
    notes: { type: D.TEXT, allowNull: true },
    user_id: { type: D.INTEGER, allowNull: true },
  }, { tableName: 'vehicle_events', timestamps: true, updatedAt: false, paranoid: false, underscored: true });

  const FleetAlertLog = sequelize.define('FleetAlertLog', {
    id: idCol(),
    tenant_id: tenantCol(),
    alert_key: { type: D.STRING(120), allowNull: false },
    sent_on: { type: D.DATEONLY, allowNull: false },
  }, { tableName: 'fleet_alert_log', timestamps: false, paranoid: false, underscored: true });

  Vehicle.associate = (m) => {
    Vehicle.belongsTo(m.StorageFacility, { foreignKey: 'base_facility_id', as: 'base' });
    Vehicle.belongsTo(m.User, { foreignKey: 'default_driver_id', as: 'defaultDriver' });
    Vehicle.hasMany(VehicleDocument, { foreignKey: 'vehicle_id', as: 'documents' });
    Vehicle.hasMany(VehicleServicePlan, { foreignKey: 'vehicle_id', as: 'plans' });
    Vehicle.hasMany(VehicleTrip, { foreignKey: 'vehicle_id', as: 'trips' });
  };
  VehicleTrip.associate = (m) => {
    VehicleTrip.belongsTo(Vehicle, { foreignKey: 'vehicle_id', as: 'vehicle' });
    VehicleTrip.belongsTo(m.User, { foreignKey: 'driver_id', as: 'driver' });
    VehicleTrip.belongsTo(m.Outbound, { foreignKey: 'outbound_id', as: 'outbound' });
    VehicleTrip.belongsTo(m.WorkOrderTask, { foreignKey: 'work_order_task_id', as: 'task' });
  };
  VehicleFuelLog.associate = (m) => {
    VehicleFuelLog.belongsTo(Vehicle, { foreignKey: 'vehicle_id', as: 'vehicle' });
    VehicleFuelLog.belongsTo(m.User, { foreignKey: 'driver_id', as: 'driver' });
    VehicleFuelLog.belongsTo(m.User, { foreignKey: 'created_by', as: 'creator' });
  };
  VehicleServiceRecord.associate = (m) => {
    VehicleServiceRecord.belongsTo(Vehicle, { foreignKey: 'vehicle_id', as: 'vehicle' });
    VehicleServiceRecord.belongsTo(VehicleServicePlan, { foreignKey: 'plan_id', as: 'plan' });
    VehicleServiceRecord.belongsTo(m.Supplier, { foreignKey: 'supplier_id', as: 'supplier' });
    VehicleServiceRecord.belongsTo(m.User, { foreignKey: 'created_by', as: 'creator' });
  };
  VehicleOtherCost.associate = (m) => {
    VehicleOtherCost.belongsTo(Vehicle, { foreignKey: 'vehicle_id', as: 'vehicle' });
    VehicleOtherCost.belongsTo(m.User, { foreignKey: 'driver_id', as: 'driver' });
    VehicleOtherCost.belongsTo(m.User, { foreignKey: 'created_by', as: 'creator' });
  };
  VehicleDocument.associate = () => { VehicleDocument.belongsTo(Vehicle, { foreignKey: 'vehicle_id', as: 'vehicle' }); };
  VehicleServicePlan.associate = () => { VehicleServicePlan.belongsTo(Vehicle, { foreignKey: 'vehicle_id', as: 'vehicle' }); };
  VehicleEvent.associate = (m) => { VehicleEvent.belongsTo(m.User, { foreignKey: 'user_id', as: 'user' }); };
  FleetDriver.associate = (m) => { FleetDriver.belongsTo(m.User, { foreignKey: 'user_id', as: 'user' }); };
  VehicleDriverAssignment.associate = (m) => {
    VehicleDriverAssignment.belongsTo(m.User, { foreignKey: 'driver_id', as: 'driver' });
    VehicleDriverAssignment.belongsTo(Vehicle, { foreignKey: 'vehicle_id', as: 'vehicle' });
  };

  return {
    FleetLookup, Vehicle, FleetDriver, VehicleDocument, VehicleDriverAssignment, VehicleTrip, VehicleFuelLog,
    VehicleServicePlan, VehicleServiceRecord, VehicleOtherCost, VehicleEvent, FleetAlertLog,
  };
};
