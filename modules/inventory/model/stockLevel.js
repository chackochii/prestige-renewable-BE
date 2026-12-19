// How much of one product one warehouse holds: on hand (physically there),
// reserved (held for jobs, stock_reservations) — available is the difference —
// and the reorder level below which it shows as low stock. Only ever changed
// by stockService, in the same transaction as the movement or reservation
// that explains it.
export default (sequelize, DataTypes) => {
    const StockLevel = sequelize.define(
        "StockLevel",
        {
            id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
            equipmentId: { type: DataTypes.INTEGER, allowNull: false },
            warehouseId: { type: DataTypes.INTEGER, allowNull: false },
            onHand: { type: DataTypes.DECIMAL(14, 3), allowNull: false, defaultValue: 0 },
            reserved: { type: DataTypes.DECIMAL(14, 3), allowNull: false, defaultValue: 0 },
            reorderLevel: { type: DataTypes.DECIMAL(14, 3), allowNull: true },
            binLocation: { type: DataTypes.STRING(60) },
        },
        {
            tableName: "stock_levels",
            indexes: [{ unique: true, fields: ["equipment_id", "warehouse_id"], name: "stock_levels_item_warehouse_uq" }],
        }
    );

    StockLevel.associate = (db) => {
        StockLevel.belongsTo(db.Equipment, { foreignKey: "equipmentId", as: "product" });
        StockLevel.belongsTo(db.Warehouse, { foreignKey: "warehouseId", as: "warehouse" });
    };

    return StockLevel;
};
