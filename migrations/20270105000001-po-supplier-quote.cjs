"use strict";

// A purchase order starts as a quote request (2027-01).
//
//   draft -> quote_requested (the supplier is emailed for their prices)
//         -> quote_received  (their prices typed in, their quote file uploaded
//                             if there is one; quantities changed, products
//                             removed) -> approved -> sent (the priced order,
//                             with the accept / reject link) -> as before.
//
// purchase_orders gets when the quote was asked for and recorded, by whom, the
// supplier's own quote number, and their quote file ({ key, name, size, mime,
// uploadedAt, uploadedById, uploadedBy } - the file sits in the Space under
// purchase-orders/<PO number>/). status is a plain string column, so the two
// new statuses need nothing more here.

module.exports = {
    async up(queryInterface, Sequelize) {
        const add = (name, spec) => queryInterface.addColumn("purchase_orders", name, spec);
        await add("quote_requested_at", { type: Sequelize.DATE, allowNull: true });
        await add("quoted_at", { type: Sequelize.DATE, allowNull: true });
        await add("quoted_by_id", { type: Sequelize.INTEGER, allowNull: true, references: { model: "users", key: "id" }, onDelete: "SET NULL" });
        await add("supplier_quote_ref", { type: Sequelize.STRING(60), allowNull: true });
        await add("supplier_quote", { type: Sequelize.JSONB, allowNull: true });
    },

    async down(queryInterface) {
        for (const name of ["supplier_quote", "supplier_quote_ref", "quoted_by_id", "quoted_at", "quote_requested_at"]) await queryInterface.removeColumn("purchase_orders", name);
    },
};
