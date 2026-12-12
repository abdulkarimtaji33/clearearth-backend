/** AssetEvent — history line of an asset: recorded, edited, status changes, photos. */
module.exports = (sequelize, DataTypes) => {
  const AssetEvent = sequelize.define(
    'AssetEvent',
    {
      id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
      tenant_id: { type: DataTypes.INTEGER, allowNull: false },
      asset_id: { type: DataTypes.INTEGER, allowNull: false },
      action: { type: DataTypes.STRING(30), allowNull: false },
      notes: { type: DataTypes.TEXT, allowNull: true },
      user_id: { type: DataTypes.INTEGER, allowNull: true },
    },
    { tableName: 'asset_events', timestamps: true, updatedAt: false, paranoid: false, underscored: true }
  );
  AssetEvent.associate = (models) => {
    AssetEvent.belongsTo(models.User, { foreignKey: 'user_id', as: 'user' });
  };
  return AssetEvent;
};
