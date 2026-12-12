/** AssetPhoto — a photo of one recorded asset. */
module.exports = (sequelize, DataTypes) => sequelize.define(
  'AssetPhoto',
  {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    tenant_id: { type: DataTypes.INTEGER, allowNull: false },
    asset_id: { type: DataTypes.INTEGER, allowNull: false },
    image_url: { type: DataTypes.STRING(500), allowNull: false },
    original_name: { type: DataTypes.STRING(255), allowNull: true },
    created_by: { type: DataTypes.INTEGER, allowNull: true },
  },
  { tableName: 'asset_photos', timestamps: true, updatedAt: false, paranoid: false, underscored: true }
);
