/** Asset — one individually recorded unit (laptop, phone…) taken from a material tracking batch. */
module.exports = (sequelize, DataTypes) => {
  const Asset = sequelize.define(
    'Asset',
    {
      id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
      tenant_id: { type: DataTypes.INTEGER, allowNull: false },
      asset_code: { type: DataTypes.STRING(40), allowNull: false },
      warehouse_batch_id: { type: DataTypes.INTEGER, allowNull: false },
      grn_id: { type: DataTypes.INTEGER, allowNull: true },
      grn_item_id: { type: DataTypes.INTEGER, allowNull: true },
      material_type_id: { type: DataTypes.INTEGER, allowNull: true },
      item_name: { type: DataTypes.STRING(255), allowNull: false },
      make: { type: DataTypes.STRING(255), allowNull: true },
      model: { type: DataTypes.STRING(255), allowNull: true },
      serial_number: { type: DataTypes.STRING(120), allowNull: true },
      condition_grade: { type: DataTypes.STRING(2), allowNull: true },
      sale_price: { type: DataTypes.DECIMAL(15, 2), allowNull: true },
      sale_currency: { type: DataTypes.STRING(10), allowNull: true },
      buyer_company_id: { type: DataTypes.INTEGER, allowNull: true },
      sold_at: { type: DataTypes.DATE, allowNull: true },
      sold_by: { type: DataTypes.INTEGER, allowNull: true },
      outbound_id: { type: DataTypes.INTEGER, allowNull: true },
      status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: 'in_stock' },
      location: { type: DataTypes.STRING(120), allowNull: true },
      specs: {
        type: DataTypes.TEXT('long'),
        allowNull: true,
        get() {
          try { return JSON.parse(this.getDataValue('specs') || '[]'); } catch (e) { return []; }
        },
        set(v) { this.setDataValue('specs', JSON.stringify(v || [])); },
      },
      notes: { type: DataTypes.TEXT, allowNull: true },
      created_by: { type: DataTypes.INTEGER, allowNull: true },
      updated_by: { type: DataTypes.INTEGER, allowNull: true },
    },
    { tableName: 'assets', timestamps: true, paranoid: false, underscored: true }
  );
  Asset.associate = (models) => {
    Asset.belongsTo(models.WarehouseBatch, { foreignKey: 'warehouse_batch_id', as: 'batch' });
    Asset.belongsTo(models.Grn, { foreignKey: 'grn_id', as: 'grn' });
    Asset.belongsTo(models.MaterialType, { foreignKey: 'material_type_id', as: 'materialType' });
    Asset.belongsTo(models.Company, { foreignKey: 'buyer_company_id', as: 'buyer' });
    Asset.belongsTo(models.Outbound, { foreignKey: 'outbound_id', as: 'outbound' });
    Asset.hasMany(models.AssetPhoto, { foreignKey: 'asset_id', as: 'photos' });
    Asset.hasMany(models.AssetEvent, { foreignKey: 'asset_id', as: 'events' });
  };
  return Asset;
};
