"use strict";

// Crew availability (Crew availability page): the days each crew, internal or
// external, is not simply free. A row per crew per day: "full" (booked all day),
// "first" / "second" (booked a half day), "leave" or "unavailable". A free day
// has no row.

/** @type {import('sequelize-cli').Migration} */
module.exports = {
    async up(queryInterface, Sequelize) {
        await queryInterface.createTable("crew_days", {
            id: { type: Sequelize.INTEGER, primaryKey: true, allowNull: false, autoIncrement: true },
            crew_id: { type: Sequelize.INTEGER, allowNull: false, references: { model: "crews", key: "id" }, onDelete: "CASCADE", onUpdate: "CASCADE" },
            day: { type: Sequelize.DATEONLY, allowNull: false },
            state: { type: Sequelize.STRING(12), allowNull: false },
            updated_by_id: { type: Sequelize.INTEGER, allowNull: true, references: { model: "users", key: "id" }, onDelete: "SET NULL", onUpdate: "CASCADE" },
            created_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
            updated_at: { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.fn("NOW") },
        });
        await queryInterface.addIndex("crew_days", ["crew_id", "day"], { unique: true, name: "crew_days_crew_day_uq" });
        await queryInterface.addIndex("crew_days", ["day"], { name: "crew_days_day_idx" });
    },
    async down(queryInterface) {
        await queryInterface.dropTable("crew_days");
    },
};
