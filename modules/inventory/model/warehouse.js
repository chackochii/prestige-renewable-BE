// A place a business unit keeps stock: a warehouse, an installer's van, a
// site store. Stock is counted per warehouse (stock_levels); each unit has a
// default one, where stock lands when no other is named.
export const WAREHOUSE_KINDS = ["warehouse", "vehicle", "site_store"];

export default (sequelize, DataTypes) => {
    const Warehouse = sequelize.define(
        "Warehouse",
        {
            id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
            businessUnitId: { type: DataTypes.INTEGER, allowNull: false },
            code: { type: DataTypes.STRING(30), allowNull: false }, // WH-01, unique within the unit
            name: { type: DataTypes.STRING(120), allowNull: false },
            kind: { type: DataTypes.STRING(20), allowNull: false, defaultValue: "warehouse", validate: { isIn: [WAREHOUSE_KINDS] } },
            address: { type: DataTypes.STRING(300) },
            // Where it is, for offering the warehouses nearest a job's site first (procurement).
            suburb: { type: DataTypes.STRING(100) },
            postcode: { type: DataTypes.STRING(10) },
            state: { type: DataTypes.STRING(10) },
            isDefault: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
            isActive: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
        },
        { tableName: "warehouses" }
    );

    Warehouse.associate = (db) => {
        Warehouse.belongsTo(db.BusinessUnit, { foreignKey: "businessUnitId", as: "businessUnit" });
        Warehouse.hasMany(db.StockLevel, { foreignKey: "warehouseId", as: "stockLevels" });
    };

    return Warehouse;
};
