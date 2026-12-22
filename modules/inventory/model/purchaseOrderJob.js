// A job an Inventory purchase order covers: one row per job the order's lines
// are allocated to (and the job a site delivery goes to), so a job's
// procurement view, its approvals and the CL-13 release find the order.
export default (sequelize, DataTypes) => {
    const PurchaseOrderJob = sequelize.define(
        "PurchaseOrderJob",
        {
            id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
            purchaseOrderId: { type: DataTypes.INTEGER, allowNull: false },
            opportunityId: { type: DataTypes.INTEGER, allowNull: false },
        },
        { tableName: "purchase_order_jobs" }
    );

    PurchaseOrderJob.associate = (db) => {
        PurchaseOrderJob.belongsTo(db.PurchaseOrder, { foreignKey: "purchaseOrderId", as: "purchaseOrder" });
        PurchaseOrderJob.belongsTo(db.Opportunity, { foreignKey: "opportunityId", as: "opportunity" });
    };

    return PurchaseOrderJob;
};
