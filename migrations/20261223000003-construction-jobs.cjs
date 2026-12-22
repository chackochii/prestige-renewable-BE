"use strict";

// Construction on the server (it was kept in each browser until now):
//  - construction_jobs: one row per job holding the construction record (tasks,
//    contractors, install window, variations) as JSON, with a version number.
//  - crew_days.opportunity_id: a crew day booked for a job when its crew and
//    dates are locked. NULL = a day set by hand on the crew calendar.

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.createTable("construction_jobs", {
            id: { type: Sequelize.INTEGER, primaryKey: true, allowNull: false, autoIncrement: true },
            opportunity_id: { type: Sequelize.INTEGER, allowNull: false, unique: true, references: { model: "opportunities", key: "id" }, onDelete: "CASCADE", onUpdate: "CASCADE" },
            business_unit_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: "business_units", key: "id" }, onDelete: "CASCADE", onUpdate: "CASCADE" },
            record: { type: Sequelize.JSONB, allowNull: false, defaultValue: {} },
            version: { type: Sequelize.INTEGER, allowNull: false, defaultValue: 1 },
            updated_by_id: { type: Sequelize.INTEGER, allowNull: true, references: { model: "users", key: "id" }, onDelete: "SET NULL", onUpdate: "CASCADE" },
            created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
            updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
        });
        await queryInterface.addColumn("crew_days", "opportunity_id", {
            type: Sequelize.INTEGER,
            allowNull: true,
            references: { model: "opportunities", key: "id" },
            onDelete: "CASCADE",
            onUpdate: "CASCADE",
        });
        await queryInterface.addIndex("crew_days", ["opportunity_id"], { name: "crew_days_opportunity_idx" });
    },
    async down(queryInterface) {
        await queryInterface.removeColumn("crew_days", "opportunity_id");
        await queryInterface.dropTable("construction_jobs");
    },
};
