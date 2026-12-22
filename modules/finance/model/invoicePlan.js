// How a job's accepted value is billed: the stages (deposit, delivery, final ...)
// and each one's share, in percent. Invoices carry the stage's key as their
// milestone. Kept balanced to 100% by invoicePlanService.
export default (sequelize, DataTypes) => {
    const InvoicePlan = sequelize.define(
        "InvoicePlan",
        {
            id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
            opportunityId: { type: DataTypes.INTEGER, allowNull: false, unique: true },
            stages: { type: DataTypes.JSONB, allowNull: false }, // [{ key, label, percent }]
            updatedById: { type: DataTypes.INTEGER, allowNull: true },
        },
        { tableName: "invoice_plans" }
    );

    InvoicePlan.associate = (db) => {
        InvoicePlan.belongsTo(db.Opportunity, { foreignKey: "opportunityId", as: "opportunity" });
        InvoicePlan.belongsTo(db.User, { foreignKey: "updatedById", as: "updatedBy" });
    };

    return InvoicePlan;
};
