// What procurement asks Inventory for: a job's BOQ line the warehouses could
// not cover — product and quantity. Inventory orders it (To order → a purchase
// order whose allocation names this request); ordered_qty and received_qty
// follow the order, and the request is fulfilled once everything has arrived
// (the goods are held for the job as they are received).
export const REQUEST_STATUSES = ["open", "fulfilled", "cancelled"];

export default (sequelize, DataTypes) => {
    const StockRequest = sequelize.define(
        "StockRequest",
        {
            id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
            businessUnitId: { type: DataTypes.INTEGER, allowNull: false },
            opportunityId: { type: DataTypes.INTEGER, allowNull: false },
            boqKey: { type: DataTypes.STRING(80), allowNull: false },
            equipmentId: { type: DataTypes.INTEGER, allowNull: false },
            quantity: { type: DataTypes.DECIMAL(14, 3), allowNull: false },
            orderedQty: { type: DataTypes.DECIMAL(14, 3), allowNull: false, defaultValue: 0 },
            receivedQty: { type: DataTypes.DECIMAL(14, 3), allowNull: false, defaultValue: 0 },
            status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: "open", validate: { isIn: [REQUEST_STATUSES] } },
            note: { type: DataTypes.TEXT },
            requestedById: { type: DataTypes.INTEGER, allowNull: true },
            cancelledAt: { type: DataTypes.DATE },
        },
        { tableName: "stock_requests" }
    );

    StockRequest.associate = (db) => {
        StockRequest.belongsTo(db.Opportunity, { foreignKey: "opportunityId", as: "opportunity" });
        StockRequest.belongsTo(db.Equipment, { foreignKey: "equipmentId", as: "product" });
        StockRequest.belongsTo(db.User, { foreignKey: "requestedById", as: "requestedBy" });
    };

    return StockRequest;
};
