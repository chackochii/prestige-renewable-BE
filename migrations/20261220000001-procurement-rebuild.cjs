"use strict";

// The rebuilt procurement module (Dec 2026).
//
//  - warehouses get a suburb, postcode and state, so procurement can offer the
//    warehouses nearest a job's site first (same postcode, then same state,
//    then the closest postcode number).
//  - stock_requests: what procurement asks Inventory for when the warehouses
//    cannot cover a BOQ line — job, BOQ line, product and quantity. Inventory
//    works through them on To order and raises the purchase orders; ordered_qty
//    and received_qty follow the orders until the request is fulfilled.
//  - The old procurement checklists (CL-11 to CL-14), supplier quotes and
//    price-variation approvals are no longer used; their data stays on
//    procurement_jobs untouched.

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface, Sequelize) {
        const fk = (model, onDelete = "SET NULL", allowNull = true) => ({
            type: Sequelize.INTEGER,
            allowNull,
            references: { model, key: "id" },
            onUpdate: "CASCADE",
            onDelete,
        });
        await queryInterface.addColumn("warehouses", "suburb", { type: Sequelize.STRING(100) });
        await queryInterface.addColumn("warehouses", "postcode", { type: Sequelize.STRING(10) });
        await queryInterface.addColumn("warehouses", "state", { type: Sequelize.STRING(10) });

        await queryInterface.createTable("stock_requests", {
            id: { type: Sequelize.INTEGER, primaryKey: true, allowNull: false, autoIncrement: true },
            business_unit_id: fk("business_units", "CASCADE", false),
            opportunity_id: fk("opportunities", "CASCADE", false),
            boq_key: { type: Sequelize.STRING(80), allowNull: false },
            equipment_id: fk("equipment", "CASCADE", false),
            quantity: { type: Sequelize.DECIMAL(14, 3), allowNull: false },
            ordered_qty: { type: Sequelize.DECIMAL(14, 3), allowNull: false, defaultValue: 0 },
            received_qty: { type: Sequelize.DECIMAL(14, 3), allowNull: false, defaultValue: 0 },
            status: { type: Sequelize.STRING(20), allowNull: false, defaultValue: "open" },
            note: { type: Sequelize.TEXT },
            requested_by_id: fk("users"),
            cancelled_at: { type: Sequelize.DATE },
            created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
            updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
        });
        await queryInterface.addIndex("stock_requests", ["business_unit_id", "status"]);
        await queryInterface.addIndex("stock_requests", ["opportunity_id"]);
    },

    async down(queryInterface) {
        await queryInterface.dropTable("stock_requests");
        for (const column of ["state", "postcode", "suburb"]) await queryInterface.removeColumn("warehouses", column);
    },
};
