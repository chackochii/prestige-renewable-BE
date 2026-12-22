// One serialised unit (an inverter, a battery, an EV charger — any product with
// track_serials): recorded when it arrives, followed to the job it is
// installed on, so warranty registration and rebate paperwork have it.
export const SERIAL_STATUSES = ["in_stock", "issued", "written_off"];

export default (sequelize, DataTypes) => {
    const SerialNumber = sequelize.define(
        "SerialNumber",
        {
            id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
            businessUnitId: { type: DataTypes.INTEGER, allowNull: false },
            equipmentId: { type: DataTypes.INTEGER, allowNull: false },
            serial: { type: DataTypes.STRING(120), allowNull: false },
            status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: "in_stock", validate: { isIn: [SERIAL_STATUSES] } },
            warehouseId: { type: DataTypes.INTEGER, allowNull: true },
            opportunityId: { type: DataTypes.INTEGER, allowNull: true },
            purchaseOrderId: { type: DataTypes.INTEGER, allowNull: true },
            receivedAt: { type: DataTypes.DATE },
            issuedAt: { type: DataTypes.DATE },
            note: { type: DataTypes.STRING(300) },
        },
        {
            tableName: "serial_numbers",
            indexes: [{ unique: true, fields: ["equipment_id", "serial"], name: "serial_numbers_item_serial_uq" }],
        }
    );

    SerialNumber.associate = (db) => {
        SerialNumber.belongsTo(db.Equipment, { foreignKey: "equipmentId", as: "product" });
        SerialNumber.belongsTo(db.Warehouse, { foreignKey: "warehouseId", as: "warehouse" });
        SerialNumber.belongsTo(db.Opportunity, { foreignKey: "opportunityId", as: "opportunity" });
    };

    return SerialNumber;
};
