// Stock held for one line of a job's BOQ, in one warehouse, until it is
// issued to the job (status "issued") or let go (status "released"). The
// warehouse's stock_levels.reserved is the sum of active reservations less
// what they have already issued.
export const RESERVATION_STATUSES = ["active", "issued", "released"];

export default (sequelize, DataTypes) => {
    const StockReservation = sequelize.define(
        "StockReservation",
        {
            id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
            businessUnitId: { type: DataTypes.INTEGER, allowNull: false },
            opportunityId: { type: DataTypes.INTEGER, allowNull: false },
            boqKey: { type: DataTypes.STRING(80), allowNull: false },
            equipmentId: { type: DataTypes.INTEGER, allowNull: false },
            warehouseId: { type: DataTypes.INTEGER, allowNull: false },
            quantity: { type: DataTypes.DECIMAL(14, 3), allowNull: false, defaultValue: 0 },
            issuedQty: { type: DataTypes.DECIMAL(14, 3), allowNull: false, defaultValue: 0 },
            status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: "active", validate: { isIn: [RESERVATION_STATUSES] } },
            purchaseOrderId: { type: DataTypes.INTEGER, allowNull: true }, // reserved as it arrived on this order
            createdById: { type: DataTypes.INTEGER, allowNull: true },
        },
        { tableName: "stock_reservations" }
    );

    StockReservation.associate = (db) => {
        StockReservation.belongsTo(db.Opportunity, { foreignKey: "opportunityId", as: "opportunity" });
        StockReservation.belongsTo(db.Equipment, { foreignKey: "equipmentId", as: "product" });
        StockReservation.belongsTo(db.Warehouse, { foreignKey: "warehouseId", as: "warehouse" });
    };

    return StockReservation;
};
