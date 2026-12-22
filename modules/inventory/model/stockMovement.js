// One change to stock, kept for good: who moved what, where, why. quantity is
// signed (in +, out −) in the product's stock units. A write-off is recorded
// "pending" and only changes stock once someone with inventory.approve
// approves it (not the person who asked); a rejected one stays, rejected.
export const MOVEMENT_KINDS = ["opening", "receipt", "issue", "return", "transfer_out", "transfer_in", "adjustment", "write_off"];
export const MOVEMENT_STATUSES = ["posted", "pending", "rejected"];

export default (sequelize, DataTypes) => {
    const StockMovement = sequelize.define(
        "StockMovement",
        {
            id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
            businessUnitId: { type: DataTypes.INTEGER, allowNull: false },
            equipmentId: { type: DataTypes.INTEGER, allowNull: false },
            warehouseId: { type: DataTypes.INTEGER, allowNull: false },
            kind: { type: DataTypes.STRING(20), allowNull: false, validate: { isIn: [MOVEMENT_KINDS] } },
            quantity: { type: DataTypes.DECIMAL(14, 3), allowNull: false },
            unitCost: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
            status: { type: DataTypes.STRING(20), allowNull: false, defaultValue: "posted", validate: { isIn: [MOVEMENT_STATUSES] } },
            opportunityId: { type: DataTypes.INTEGER, allowNull: true }, // the job it went to / came back from
            purchaseOrderId: { type: DataTypes.INTEGER, allowNull: true }, // the order it arrived on
            transferGroup: { type: DataTypes.STRING(40) }, // pairs a transfer's out and in
            serials: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
            reason: { type: DataTypes.STRING(60) }, // write-off / adjustment: damaged, faulty, count, …
            note: { type: DataTypes.TEXT },
            createdById: { type: DataTypes.INTEGER, allowNull: true },
            approvedById: { type: DataTypes.INTEGER, allowNull: true },
            approvedAt: { type: DataTypes.DATE },
            rejectionReason: { type: DataTypes.TEXT },
        },
        { tableName: "stock_movements" }
    );

    StockMovement.associate = (db) => {
        StockMovement.belongsTo(db.Equipment, { foreignKey: "equipmentId", as: "product" });
        StockMovement.belongsTo(db.Warehouse, { foreignKey: "warehouseId", as: "warehouse" });
        StockMovement.belongsTo(db.Opportunity, { foreignKey: "opportunityId", as: "opportunity" });
        StockMovement.belongsTo(db.PurchaseOrder, { foreignKey: "purchaseOrderId", as: "purchaseOrder" });
        StockMovement.belongsTo(db.User, { foreignKey: "createdById", as: "createdBy" });
        StockMovement.belongsTo(db.User, { foreignKey: "approvedById", as: "approvedBy" });
    };

    return StockMovement;
};
