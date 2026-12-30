// A purchase order: drafted, sent to the supplier once it may be, then
// confirmed, scheduled for delivery and received.
//
// An Inventory order starts as a quote request: draft -> quote_requested (the
// supplier is asked for their prices) -> quote_received (their prices typed in,
// their quote file kept) -> approved -> sent (the priced order) -> confirmed ...
//
//  - source "inventory" (Dec 2026 on): raised from Inventory → To order. One
//    order can cover several jobs and restock; `lines` are product lines
//    [{ lineId, productId, name, brand, unit, quantity, unitCost, receivedQty,
//    allocations: [{ opportunityId, boqKey, quantity }] }] and
//    purchase_order_jobs lists the jobs. Delivered to a warehouse (warehouseId)
//    or straight to a job's site (deliveryOpportunityId).
//  - source "job" (before): raised on one job (opportunityId); `lines` are the
//    keys of the BOQ lines it covers (procurement_jobs.boq).
export const PURCHASE_ORDER_STATUSES = ["draft", "quote_requested", "quote_received", "sent", "confirmed", "scheduled", "delivered", "rejected"];

export default (sequelize, DataTypes) => {
    const PurchaseOrder = sequelize.define(
        "PurchaseOrder",
        {
            id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
            opportunityId: { type: DataTypes.INTEGER, allowNull: true }, // null: an Inventory order (see purchase_order_jobs)
            ref: { type: DataTypes.STRING, allowNull: false }, // the PO number, e.g. PO-26-0112
            supplier: { type: DataTypes.STRING }, // e.g. "Atlas Storage APAC"
            items: { type: DataTypes.TEXT }, // free-text description, kept for older rows
            lines: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
            amount: { type: DataTypes.DECIMAL(14, 2), allowNull: false, defaultValue: 0 },
            eta: { type: DataTypes.DATEONLY }, // the supplier's delivery estimate
            scheduledFor: { type: DataTypes.DATEONLY }, // the delivery slot agreed with site
            status: {
                type: DataTypes.STRING(20),
                allowNull: false,
                defaultValue: "draft",
                validate: { isIn: [PURCHASE_ORDER_STATUSES] },
            },
            sentAt: { type: DataTypes.DATE },
            confirmedAt: { type: DataTypes.DATE },
            deliveredAt: { type: DataTypes.DATE },
            receivedBy: { type: DataTypes.STRING(120) },
            deliveryEvidence: { type: DataTypes.STRING },
            confirmingUserId: { type: DataTypes.INTEGER, allowNull: true },
            createdById: { type: DataTypes.INTEGER, allowNull: true },
            // Approval must come from someone other than createdById —
            // enforced via approvalPolicy.assertNotPurchaseOrderSelfApproval.
            approvedById: { type: DataTypes.INTEGER, allowNull: true },
            approvedAt: { type: DataTypes.DATE },
            businessUnitId: { type: DataTypes.INTEGER, allowNull: true },
            supplierId: { type: DataTypes.INTEGER, allowNull: true },
            warehouseId: { type: DataTypes.INTEGER, allowNull: true },
            deliveryOpportunityId: { type: DataTypes.INTEGER, allowNull: true },
            source: { type: DataTypes.STRING(20), allowNull: false, defaultValue: "job", validate: { isIn: [["job", "inventory"]] } },
            notes: { type: DataTypes.TEXT },
            // Additional items: [{ description, quantity, unitCost }] - freight, consumables
            // and the like. On the order and in its total, never received into stock.
            extras: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
            // Makes the supplier's link (utils: purchaseOrderService.linkTokenFor); a new salt cancels it.
            linkSalt: { type: DataTypes.STRING(40) },
            // The supplier's answer from that link: accepted -> the order is confirmed, rejected -> status "rejected".
            supplierResponse: { type: DataTypes.STRING(10), validate: { isIn: [["accepted", "rejected"]] } },
            supplierRespondedAt: { type: DataTypes.DATE },
            supplierResponseName: { type: DataTypes.STRING(120) },
            supplierResponseNote: { type: DataTypes.TEXT },
            // { reason, at, by } — raised before the job's approvals were
            // reopened: held (not sent) until someone marks it reviewed.
            reviewFlag: { type: DataTypes.JSONB },
            // The quote request: when the supplier was asked for prices, and when their quote was recorded and by whom.
            quoteRequestedAt: { type: DataTypes.DATE },
            quotedAt: { type: DataTypes.DATE },
            quotedById: { type: DataTypes.INTEGER, allowNull: true },
            supplierQuoteRef: { type: DataTypes.STRING(60) }, // the supplier's own quote number
            // The supplier's quote file: { key, name, size, mime, uploadedAt, uploadedById, uploadedBy }.
            supplierQuote: { type: DataTypes.JSONB },
        },
        { tableName: "purchase_orders" }
    );

    PurchaseOrder.associate = (db) => {
        PurchaseOrder.belongsTo(db.Opportunity, { foreignKey: "opportunityId", as: "opportunity" });
        PurchaseOrder.belongsTo(db.User, { foreignKey: "confirmingUserId", as: "confirmingUser" });
        PurchaseOrder.belongsTo(db.User, { foreignKey: "createdById", as: "createdBy" });
        PurchaseOrder.belongsTo(db.User, { foreignKey: "approvedById", as: "approvedBy" });
        PurchaseOrder.belongsTo(db.User, { foreignKey: "quotedById", as: "quotedBy" });
        PurchaseOrder.belongsTo(db.BusinessUnit, { foreignKey: "businessUnitId", as: "businessUnit" });
        PurchaseOrder.belongsTo(db.Supplier, { foreignKey: "supplierId", as: "supplierRecord" });
        PurchaseOrder.belongsTo(db.Warehouse, { foreignKey: "warehouseId", as: "warehouse" });
        PurchaseOrder.belongsTo(db.Opportunity, { foreignKey: "deliveryOpportunityId", as: "deliveryJob" });
        PurchaseOrder.hasMany(db.PurchaseOrderJob, { foreignKey: "purchaseOrderId", as: "jobs" });
    };

    return PurchaseOrder;
};
