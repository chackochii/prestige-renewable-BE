"use strict";

// A job's invoice plan: the stages its accepted value is billed in (deposit,
// delivery, final ...) and the share of the value each one takes. It used to
// live in the browser of whoever set it up, so another person - or the same
// person on another machine - saw the unit's standard split instead. Now the
// server keeps it, and rebalances the stages still to be invoiced whenever an
// invoice is raised, changed, cancelled or deleted (invoicePlanService).

const TABLE = "invoice_plans";

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.createTable(TABLE, {
            id: { type: Sequelize.INTEGER, autoIncrement: true, primaryKey: true },
            opportunity_id: {
                type: Sequelize.INTEGER,
                allowNull: false,
                unique: true,
                references: { model: "opportunities", key: "id" },
                onDelete: "CASCADE",
            },
            stages: { type: Sequelize.JSONB, allowNull: false }, // [{ key, label, percent }]
            updated_by_id: { type: Sequelize.INTEGER, allowNull: true, references: { model: "users", key: "id" }, onDelete: "SET NULL" },
            created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.literal("NOW()") },
            updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.literal("NOW()") },
        });
    },
    async down(queryInterface) {
        await queryInterface.dropTable(TABLE);
    },
};
