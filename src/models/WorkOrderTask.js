/**
 * WorkOrderTask Model - Individual task within a work order
 */
module.exports = (sequelize, DataTypes) => {
  const WorkOrderTask = sequelize.define(
    'WorkOrderTask',
    {
      id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
      },
      work_order_id: {
        type: DataTypes.INTEGER,
        allowNull: false,
        references: { model: 'work_orders', key: 'id' },
      },
      type_of_work: {
        type: DataTypes.STRING(255),
        allowNull: true,
        comment: 'Description of the type of work to be done',
      },
      work_type_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: { model: 'work_types', key: 'id' },
      },
      expense: {
        type: DataTypes.DECIMAL(15, 2),
        allowNull: true,
        comment: 'Estimated or actual expense for this task',
      },
      estimated_duration: {
        type: DataTypes.STRING(100),
        allowNull: true,
        comment: 'e.g. "2 hours", "3 days"',
      },
      start_date: {
        type: DataTypes.DATEONLY,
        allowNull: true,
      },
      end_date: {
        type: DataTypes.DATEONLY,
        allowNull: true,
      },
      assigned_to: {
        type: DataTypes.INTEGER,
        allowNull: true,
        references: { model: 'users', key: 'id' },
      },
      status: {
        type: DataTypes.ENUM('not_started', 'in_progress', 'completed'),
        defaultValue: 'not_started',
      },
      notes: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      vehicle_id: {
        type: DataTypes.INTEGER,
        allowNull: true,
        comment: 'Fleet vehicle assigned to this (pickup) task',
      },
      rental_labours: {
        type: DataTypes.TEXT,
        allowNull: true,
        comment: 'JSON array of rented labourers [{ name, phone, company }] (not ERP users)',
        get() { try { return JSON.parse(this.getDataValue('rental_labours') || '[]'); } catch (e) { return []; } },
        set(v) { this.setDataValue('rental_labours', Array.isArray(v) && v.length ? JSON.stringify(v) : null); },
      },
      rental_vehicles: {
        type: DataTypes.TEXT,
        allowNull: true,
        comment: 'JSON array of rented vehicles [{ description, plate, supplier }] (not fleet vehicles)',
        get() { try { return JSON.parse(this.getDataValue('rental_vehicles') || '[]'); } catch (e) { return []; } },
        set(v) { this.setDataValue('rental_vehicles', Array.isArray(v) && v.length ? JSON.stringify(v) : null); },
      },
      pickup_quantity: {
        type: DataTypes.STRING(100),
        allowNull: true,
      },
      pickup_condition: {
        type: DataTypes.STRING(100),
        allowNull: true,
      },
      pickup_uom: {
        type: DataTypes.STRING(50),
        allowNull: true,
      },
      sort_order: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0,
      },
    },
    {
      tableName: 'work_order_tasks',
      timestamps: true,
      underscored: true,
      paranoid: false,
      indexes: [
        { fields: ['work_order_id'] },
        { fields: ['assigned_to'] },
        { fields: ['work_type_id'] },
      ],
    }
  );

  WorkOrderTask.associate = models => {
    WorkOrderTask.belongsTo(models.WorkOrder, { foreignKey: 'work_order_id', as: 'workOrder' });
    // Legacy single assignee (first of `assigneeRows`, kept for back-compat reads e.g. the driver app).
    WorkOrderTask.belongsTo(models.User, { foreignKey: 'assigned_to', as: 'assignedUser' });
    WorkOrderTask.belongsTo(models.WorkType, { foreignKey: 'work_type_id', as: 'workType' });
    WorkOrderTask.hasMany(models.WorkOrderTaskExpense, { foreignKey: 'work_order_task_id', as: 'expenses' });
    WorkOrderTask.hasMany(models.WorkOrderTaskFile, { foreignKey: 'task_id', as: 'files' });
    // Multiple assignees.
    WorkOrderTask.hasMany(models.WorkOrderTaskAssignee, { foreignKey: 'task_id', as: 'assigneeRows' });
    WorkOrderTask.belongsToMany(models.User, {
      through: models.WorkOrderTaskAssignee,
      foreignKey: 'task_id',
      otherKey: 'user_id',
      as: 'assignees',
    });
  };

  return WorkOrderTask;
};
